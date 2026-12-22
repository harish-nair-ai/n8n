import { Logger } from '@n8n/backend-common';
import { Service } from '@n8n/di';
import type { LifecycleEvent, StepJournalEntryDetail } from '@n8n/engine';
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

type StepStarted = Extract<LifecycleEvent, { type: 'step:started' }>;

/**
 * Shows the calls of an agent step as runs of its sub-nodes in the editor.
 *
 * A tool call is a spawned step: the event of its start carries the call. A
 * chat model call or a memory call is an entry of the step journal: an event
 * that points to journal entries makes the reporter load them.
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
	 * Loads the journal entries that the event points to: the chat model calls
	 * and memory calls that the step wrote. Returns `undefined` when the event
	 * points to none.
	 *
	 * If the load fails, it logs the error and the relay sends the event without the calls.
	 */
	loadJournal(update: LifecycleEvent): Promise<StepJournalEntryDetail[]> | undefined {
		if (!('journal' in update) || !update.journal) return undefined;

		return this.dataPlane
			.getStepJournal(update.executionId as ExecutionIdV2, update.stepId, update.journal)
			.catch((error: unknown) => {
				this.logger.error('Failed to read the agent runs of an engine v2 execution', {
					executionId: update.executionId,
					type: update.type,
					error,
				});
				return [];
			});
	}

	/**
	 * Opens the run of a tool call under its sub-node. Returns `undefined` when
	 * the event carries no tool call.
	 */
	openToolCallRun(update: StepStarted, session: EngineV2PushSession): EngineV2StepRun | undefined {
		const action = isV1Action(update.actionContext) ? update.actionContext : undefined;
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
