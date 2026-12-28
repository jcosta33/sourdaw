import { type AgentRun } from '../models/AgentRun';
import { type AgentRunPlanBoundRefusal } from '../validators/readAgentRunPlanBoundRefusal';

import { describeAgentRunPlanBoundRefusal } from './describeAgentRunPlanBoundRefusal';
import { readAgentRunAdmissionRefusal } from './readAgentRunAdmissionRefusal';

export class AgentRunAdmissionError extends Error {
    constructor(readonly refusal: AgentRunPlanBoundRefusal) {
        super(describeAgentRunPlanBoundRefusal(refusal));
    }
}

/** The write path itself refuses a run its admission would refuse, before anything is persisted. */
export function requireAdmittedAgentRun(run: AgentRun): AgentRun {
    const refusal = readAgentRunAdmissionRefusal(run);
    if (refusal !== null) {
        throw new AgentRunAdmissionError(refusal);
    }
    return run;
}
