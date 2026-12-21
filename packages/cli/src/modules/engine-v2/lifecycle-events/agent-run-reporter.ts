import { Logger } from '@n8n/backend-common';
import { Service } from '@n8n/di';
import type { LifecycleEvent, StepDetail, StepJournalEntryDetail } from '@n8n/engine';
import {
	isSubNodeRunJournalEntry,
	isV1Action,
	toJournalSource,
	toJournalTaskData,
	toToolSource,
} from '@n8n/node-engine-compatibility';

import type { ExecutionIdV2 } from '@/executions/execution-id';
import { EngineDataPlaneProxyService } from '@/services/engine-data-plane-proxy.service';
import type { EngineV2PushSession, EngineV2StepRun } from '@/services/engine-v2-push-session';

import { EngineV2RunMessages } from './engine-v2-run-messages';

/** A lifecycle event scoped to one step. */
type StepUpdate = Extract<LifecycleEvent, { stepId: string }>;

/** The data that the reporter loaded from the data plane for an event. */
export type StepRead = { journalEntries: StepJournalEntryDetail[]; step?: StepDetail };

/**
 * Shows the calls of an agent step as runs of its sub-nodes in the editor.
 *
 * A tool call is a spawned step: its event has no input, so the reporter
 * loads the call from the step record when the step starts. A chat model
 * call or a memory call is an entry of the step journal: an event that
 * points to journal entries makes the reporter load them.
 */
@Service()
export class AgentRunReporter {
	constructor(
		private readonly dataPlane: EngineDataPlaneProxyService,
		private readonly messages: EngineV2RunMessages,
		private readonly logger: Logger,
	) {
		this.logger = this.logger.scoped('engine-v2');
	}

	/**
	 * Loads from the data plane the data that the event does not carry.
	 * Returns `undefined` when the event has all that the relay needs.
	 *
	 * - Journal entries: when the event has a `journal` pointer, it loads the
	 *   chat model calls and memory calls that the step wrote.
	 * - Step record: when a spawned step (a tool call) starts, it loads the
	 *   tool and its input.
	 *
	 * If a load fails, it logs the error and the relay sends the event without the data.
	 */
	load(update: LifecycleEvent): Promise<StepRead> | undefined {
		if (!('stepId' in update)) return undefined;
		const journal = 'journal' in update ? update.journal : undefined;
		const readsStep = update.spawnedBy !== undefined && update.type === 'step:started';
		if (!journal && !readsStep) return undefined;

		const executionId = update.executionId as ExecutionIdV2;
		return Promise.all([
			journal ? this.dataPlane.getStepJournal(executionId, update.stepId, journal) : [],
			readsStep ? this.dataPlane.getStep(executionId, update.stepId) : undefined,
		]).then(
			([journalEntries, step]) => ({ journalEntries, step }),
			(error: unknown) => {
				this.logger.error('Failed to read the agent runs of an engine v2 execution', {
					executionId: update.executionId,
					type: update.type,
					error,
				});
				return { journalEntries: [] };
			},
		);
	}

	/**
	 * Opens the run of a tool call under its sub-node, with the input from the
	 * step record. Returns `undefined` when the step is not a known tool call.
	 */
	openToolCallRun(
		update: StepUpdate,
		session: EngineV2PushSession,
		step: StepDetail | undefined,
	): EngineV2StepRun | undefined {
		const action = isV1Action(step?.actionContext) ? step.actionContext : undefined;
		const declaring = update.spawnedBy && session.steps.get(update.spawnedBy.stepId);
		const parent = declaring && session.callsShowUnder(declaring);
		if (!action || !parent) return undefined;

		const source = toToolSource(parent, action, session.subNodeRuns);
		const run = session.openSubNodeRun(action.nodeName, Date.parse(update.at), source);
		run.action = action;
		session.steps.set(update.stepId, run);
		return run;
	}

	/**
	 * Reports each chat model call and memory call of the entries that the
	 * editor does not have yet, under the run of the step that wrote it. A
	 * step that waits and resumes writes the same entries again.
	 */
	sendJournalRuns(
		executionId: string,
		entries: StepJournalEntryDetail[],
		session: EngineV2PushSession,
	): void {
		for (const entry of entries) {
			const step = session.steps.get(entry.stepId);
			const parent = step && session.callsShowUnder(step);
			if (!parent || session.journalRuns.has(entry.id)) continue;
			if (!isSubNodeRunJournalEntry(entry.payload)) continue;

			const { node, parentNode } = entry.payload;
			const taskData = toJournalTaskData(entry.payload);
			const source = toJournalSource(parent, parentNode);
			const run = session.openSubNodeRun(node, taskData.startTime, source);
			session.journalRuns.add(entry.id);
			this.messages.sendNodeExecuteBefore(session, executionId, node, run);
			session.assignNodeRun(run);
			this.messages.sendNodeExecuteAfter(session, executionId, node, {
				...taskData,
				executionIndex: run.executionIndex,
				source: run.source,
			});
		}
	}
}
