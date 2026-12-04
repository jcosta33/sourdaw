import { beforeEach, describe, expect, it } from 'vitest';

import { readPersistedAgentRunText } from '../../__tests__/readPersistedAgentRunText';
import { AGENT_RUN_MAX_TEXT_LENGTH, type AgentRun } from '../../models/AgentRun';
import { agentRunLifecycle } from '../../useCases/agentRunLifecycle';
import { persistAgentRunState, readAgentRunState } from '../agentRunStore';

const RUN_ID = 'persist-refusal-run';
const REFUSAL = 'Agent run state contains data outside the persistent schema bounds';

function readCreatedRun(): AgentRun {
    const run = agentRunLifecycle.get(RUN_ID);
    if (run === null) {
        throw new Error('Expected the created run.');
    }
    return run;
}

const droppedWhole: Array<{ name: string; corrupt: (run: AgentRun) => AgentRun }> = [
    {
        name: 'a budget limit key longer than the text bound',
        corrupt: (run) => ({
            ...run,
            budgets: { ...run.budgets, limits: { ['k'.repeat(AGENT_RUN_MAX_TEXT_LENGTH + 1)]: 1 } },
        }),
    },
    {
        name: 'an error with an empty message',
        corrupt: (run) => ({
            ...run,
            errors: [{ code: 'empty-message', message: '', occurredAt: 5, retriable: false, workId: null }],
        }),
    },
];

describe('persisting a run the restore reader drops whole', () => {
    beforeEach(() => {
        agentRunLifecycle.clear();
        agentRunLifecycle.create({
            runId: RUN_ID,
            request: 'Brighten the vocal.',
            mode: 'plan',
            createdRevision: 'revision-1',
            createdAt: 100,
        });
    });

    it.each(droppedWhole)('throws for $name and leaves the stored text unchanged', ({ corrupt }) => {
        const state = readAgentRunState();
        const storedBefore = readPersistedAgentRunText();

        expect(() => {
            persistAgentRunState({ ...state, runs: [corrupt(readCreatedRun())] });
        }).toThrow(REFUSAL);

        expect(readPersistedAgentRunText()).toBe(storedBefore);
        expect(readAgentRunState().runs.map((run) => run.runId)).toEqual([RUN_ID]);
    });
});
