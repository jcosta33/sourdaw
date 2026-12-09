import { type AgentRunSagaStep } from '../models/AgentRun';

export function createAgentSagaStep(
    input: Omit<AgentRunSagaStep, 'compensation'> & { compensationAvailable: boolean }
): AgentRunSagaStep {
    const { compensationAvailable, ...step } = input;
    return {
        ...step,
        relatedArtifactIds: [...input.relatedArtifactIds],
        compensation: { available: compensationAvailable, attempts: 0, lastError: null },
    };
}
