import { type AgentRun } from '../models/AgentRun';

import { describeAgentRunPlanBoundRefusal } from './describeAgentRunPlanBoundRefusal';
import { readAgentRunAdmissionRefusal } from './readAgentRunAdmissionRefusal';

/** The write path itself refuses a run its admission would refuse, before anything is persisted. */
export function requireAdmittedAgentRun(run: AgentRun): AgentRun {
    const refusal = readAgentRunAdmissionRefusal(run);
    if (refusal !== null) {
        throw new Error(describeAgentRunPlanBoundRefusal(refusal));
    }
    return run;
}
