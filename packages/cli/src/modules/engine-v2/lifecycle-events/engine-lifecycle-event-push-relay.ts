import { Logger } from '@n8n/backend-common';
import { Service } from '@n8n/di';
import type { LifecycleEvent, StepError } from '@n8n/engine';
import { fromStepInputs, fromV1ErrorDetails, toToolCallData } from '@n8n/node-engine-compatibility';
import type { ExecutionStatus, INodeExecutionData, ITaskData } from 'n8n-workflow';

import { Push } from '@/push';
import { EngineV2PushRegistry } from '@/services/engine-v2-push-registry.service';
import type { EngineV2PushSession, EngineV2StepRun } from '@/services/engine-v2-push-session';

import { AgentRunReporter } from './agent-run-reporter';
import { EngineV2RunMessages } from './engine-v2-run-messages';

/** A lifecycle event scoped to one step. */
type StepUpdate = Extract<LifecycleEvent, { stepId: string }>;

type ExecutionStarted = Extract<LifecycleEvent, { type: 'execution:started' }>;

type StepStarted = Extract<LifecycleEvent, { type: 'step:started' }>;

type StepOutcomeUpdate = Extract<LifecycleEvent, { type: 'step:completed' | 'step:failed' }>;

/**
 * How a step settled. A completed step may have no outputs: the channel
 * sender drops them from the event when the frame is over its size limit.
 */
type StepOutcome =
	| { status: 'success'; outputs: INodeExecutionData[][] | undefined }
	| { status: 'error'; error: StepError };

/** What a `nodeExecuteAfter` message reports: an outcome, or a wait with none yet. */
type StepReport = StepOutcome | { status: 'waiting' };

/**
 * Relays engine lifecycle events to the editor as push messages.
 *
 * Reuses the push messages v1 runs already send, so the frontend needs no
 * engine-specific code. The calls of an agent step show as runs of its
 * sub-nodes; {@link AgentRunReporter} handles them.
 */
@Service()
export class EngineLifecycleEventPushRelay {
	constructor(
		private readonly registry: EngineV2PushRegistry,
		private readonly push: Push,
		private readonly messages: EngineV2RunMessages,
		private readonly agentRuns: AgentRunReporter,
		private readonly logger: Logger,
	) {
		this.logger = this.logger.scoped('engine-v2');
	}

	/**
	 * Resolves when every event is relayed. An event is relayed before this
	 * returns when it needs no data from the data plane and no earlier event
	 * of its execution still waits for such data.
	 */
	async relay(events: LifecycleEvent[]): Promise<void> {
		const pending: Array<Promise<void>> = [];
		for (const update of events) {
			const session = this.registry.get(update.executionId);
			// No session means nothing is watching this run — safe to drop.
			if (!session) continue;

			const relayed = this.enqueue(update, session);
			if (relayed) pending.push(relayed);
		}
		await Promise.all(pending);
	}

	/**
	 * Relays the event now. If the event needs data from the data plane, or an
	 * earlier event of its execution waits, it is relayed after them.
	 */
	private enqueue(update: LifecycleEvent, session: EngineV2PushSession): Promise<void> | undefined {
		const load = this.agentRuns.loadJournal(update);
		if (!load && !session.pending) {
			this.isolate(update, () => this.relayOne(update, session));
			return undefined;
		}

		const relayed = Promise.all([session.pending, load]).then(([, journalEntries]) => {
			// A terminal event before this one released the session: the editor has the end of the run.
			if (this.registry.get(update.executionId) !== session) return;
			// The calls go first, so the editor shows them under the agent before the agent ends.
			if (journalEntries) {
				this.isolate(update, () =>
					this.agentRuns.sendJournalRuns(update.executionId, journalEntries, session),
				);
			}
			this.isolate(update, () => this.relayOne(update, session));
		});
		session.pending = relayed;
		void relayed.finally(() => {
			if (session.pending === relayed) session.pending = undefined;
		});
		return relayed;
	}

	/** Isolates failures so one bad event doesn't drop the rest of the batch. */
	private isolate(update: LifecycleEvent, relay: () => void): void {
		try {
			relay();
		} catch (error) {
			this.logger.error('Failed to relay engine lifecycle event to the editor', {
				executionId: update.executionId,
				type: update.type,
				error,
			});
		}
	}

	private relayOne(update: LifecycleEvent, session: EngineV2PushSession): void {
		switch (update.type) {
			case 'execution:started':
				return this.onExecutionStarted(update, session);
			case 'step:started':
				return this.onStepStarted(update, session);
			case 'step:completed':
			case 'step:failed':
				return this.onStepOutcome(update, session);
			case 'step:waiting':
				return this.onStepWaiting(update, session);
			case 'step:round-recorded':
				// The step waits for its spawned steps, but the editor shows it as
				// running until it settles, as in a v1 run. Its calls went out first.
				return;
			case 'execution:completed':
				return this.onExecutionFinished(update.executionId, update.workflowId, 'success', session);
			case 'execution:failed':
				return this.onExecutionFinished(update.executionId, update.workflowId, 'error', session);
			case 'execution:cancelled':
				return this.onExecutionFinished(update.executionId, update.workflowId, 'canceled', session);
			case 'execution:waiting':
				// The editor shows a wait on its node from `step:waiting`, and has no
				// message for a waiting execution.
				return;
		}
	}

	/**
	 * Announces the run, then reports the trigger's run, since the engine never
	 * announces it as a step.
	 *
	 * `executionStarted` is what a run the editor did not start over REST (a
	 * test webhook, an Instance AI run) initialises from. The editor replaces
	 * its staged run data with `flattedRunData`, so it holds all the run data
	 * the run reuses.
	 */
	private onExecutionStarted(update: ExecutionStarted, session: EngineV2PushSession): void {
		const { executionId, at } = update;
		const { start, trigger } = session;
		// Clear before use so a redelivery can't re-emit either message or hold
		// onto the (possibly large) run and pinned data.
		session.start = undefined;
		session.trigger = undefined;

		if (start) {
			this.push.send(
				{
					type: 'executionStarted',
					data: {
						executionId,
						mode: start.mode,
						source: start.source,
						startedAt: new Date(at),
						workflowId: update.workflowId,
						workflowName: start.workflowName,
						flattedRunData: start.flattedRunData,
					},
				},
				session.pushRef,
				session.userId,
			);
		}

		// No trigger, no node to report outputs for.
		if (!trigger) return;

		// The trigger has no step id, so it isn't tracked in `steps`.
		const run = session.openRun(Date.parse(at));

		this.messages.sendNodeExecuteBefore(session, executionId, trigger.nodeName, run);
		this.sendReport(executionId, trigger.nodeName, run, session, {
			executionTime: 0,
			report: { status: 'success', outputs: trigger.outputs },
		});
	}

	/**
	 * Opens the run of the step. A tool call shows under its sub-node. Without
	 * the call, the run shows as for a graph step.
	 */
	private onStepStarted(update: StepStarted, session: EngineV2PushSession): void {
		const known = session.steps.get(update.stepId);
		if (known?.waiting && !known.settled) {
			// A resumed wait. Keep the first start time: the editor's logs drop a
			// start that matches an existing run, and would keep a newer one as a
			// stale "running" row.
			this.messages.sendNodeExecuteBefore(
				session,
				update.executionId,
				this.nodeNameOf(update, known),
				known,
			);
			known.waiting = false;
			return;
		}
		if (known) return;

		const run =
			this.agentRuns.openToolCallRun(update, session) ??
			session.openStepRun(update, Date.parse(update.at));
		this.messages.sendNodeExecuteBefore(
			session,
			update.executionId,
			this.nodeNameOf(update, run),
			run,
		);
	}

	/**
	 * Reports the outcome of a step. A completed step whose outputs were too
	 * large for the event reports success without data. The editor gets the
	 * data when it loads the execution at the end.
	 */
	private onStepOutcome(update: StepOutcomeUpdate, session: EngineV2PushSession): void {
		const run = this.runFor(update, session);
		if (run.settled) return;

		const outputs = update.type === 'step:completed' ? update.outputs : undefined;
		this.sendReport(update.executionId, this.nodeNameOf(update, run), run, session, {
			executionTime: this.executionTimeOf(update, run),
			report:
				update.type === 'step:completed'
					? { status: 'success', outputs: outputs ? fromStepInputs(outputs) : undefined }
					: { status: 'error', error: update.error },
		});

		run.settled = true;
	}

	/**
	 * Shows the node as waiting. The step's outcome comes later, with the same
	 * `executionIndex`, and the editor replaces the waiting run with it.
	 */
	private onStepWaiting(update: StepUpdate, session: EngineV2PushSession): void {
		const started = session.steps.get(update.stepId);
		if (started?.settled || started?.waiting) return;

		const run = this.runFor(update, session);
		this.sendReport(update.executionId, this.nodeNameOf(update, run), run, session, {
			executionTime: this.executionTimeOf(update, run),
			report: { status: 'waiting' },
		});

		run.waiting = true;
	}

	/** The run `step:started` opened, or a new one so a lost start loses nothing else. */
	private runFor(update: StepUpdate, session: EngineV2PushSession): EngineV2StepRun {
		return session.steps.get(update.stepId) ?? session.openStepRun(update, Date.parse(update.at));
	}

	/** A tool call shows under the name of its sub-node. */
	private nodeNameOf(update: StepUpdate, run: EngineV2StepRun): string {
		return run.action?.nodeName ?? update.nodeName;
	}

	private executionTimeOf(update: StepUpdate, run: EngineV2StepRun): number {
		// Same clock, same process — the difference is safe to trust.
		return Math.max(0, Date.parse(update.at) - run.startTime);
	}

	private onExecutionFinished(
		executionId: string,
		workflowId: string,
		status: ExecutionStatus,
		session: EngineV2PushSession,
	): void {
		this.push.send(
			{ type: 'executionFinished', data: { executionId, workflowId, status } },
			session.pushRef,
			session.userId,
		);

		// Releasing here makes a redelivered terminal event a no-op.
		this.registry.release(executionId);
	}

	/** Reports the outcome or the wait of a run as v1 task data. */
	private sendReport(
		executionId: string,
		nodeName: string,
		run: EngineV2StepRun,
		session: EngineV2PushSession,
		result: { executionTime: number; report: StepReport },
	): void {
		const { executionTime, report } = result;
		const outputs = report.status === 'success' ? report.outputs : undefined;
		session.assignNodeRun(run);

		const taskData: ITaskData = {
			startTime: run.startTime,
			executionIndex: run.executionIndex,
			source: run.source,
			executionTime,
			executionStatus: report.status,
			// A graph step has only `main` outputs. A tool call has its input and its connection type.
			...(run.action
				? toToolCallData(run.action, outputs)
				: { data: outputs ? { main: outputs } : undefined }),
			...(report.status === 'error'
				? {
						error: fromV1ErrorDetails(
							report.error.name,
							report.error.message,
							report.error.details,
						),
					}
				: {}),
		};

		this.messages.sendNodeExecuteAfter(session, executionId, nodeName, taskData);
	}
}
