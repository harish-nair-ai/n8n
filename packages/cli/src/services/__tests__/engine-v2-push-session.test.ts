import { EngineV2PushSession } from '@/services/engine-v2-push-session';

const source = { previousNode: 'Agent', previousNodeOutput: 0, previousNodeRun: 0 };

describe('EngineV2PushSession', () => {
	let session: EngineV2PushSession;

	beforeEach(() => {
		session = new EngineV2PushSession('push-1', 'wf-1');
	});

	it('gives each opened run the next executionIndex', () => {
		const trigger = session.openRun(0);
		const step = session.openStepRun({ stepId: 's1', nodeName: 'Agent', iteration: 0 }, 0);
		const call = session.openSubNodeRun('Tool', 0, source);

		expect([trigger, step, call].map((run) => run.executionIndex)).toEqual([0, 1, 2]);
	});

	it('gives a graph step run the run index of its iteration when it opens', () => {
		const run = session.openStepRun({ stepId: 's1', nodeName: 'Agent', iteration: 2 }, 0);

		expect(run.nodeRun).toEqual({ name: 'Agent', run: 2 });
		expect(session.steps.get('s1')).toBe(run);
	});

	it('gives the runs of each sub-node their run index in the order that they open', () => {
		const runs = ['Tool', 'Model', 'Tool'].map((name) => session.openSubNodeRun(name, 0, source));

		expect(runs.map((run) => run.nodeRun)).toEqual([
			{ name: 'Tool', run: 0 },
			{ name: 'Model', run: 0 },
			{ name: 'Tool', run: 1 },
		]);
	});
});
