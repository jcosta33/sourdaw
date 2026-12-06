import { type AgentRun } from '../models/AgentRun';
import { readRestoredAgentRun } from '../stores/agentRunStore';
import { readAgentRunBoundRefusal } from '../validators/readAgentRunBoundRefusal';
import { type AgentRunPlanBoundRefusal } from '../validators/readAgentRunPlanBoundRefusal';
import { readAgentRunRestoreRefusal } from '../validators/readAgentRunRestoreRefusal';

/**
 * Whether the run a write would leave is read back unchanged on the next launch; `null` admits it.
 * The named bound refusals come first; the restore reader's own reading is the backstop, so no rule
 * the reader enforces can drift from what a write admits.
 */
export function readAgentRunAdmissionRefusal(run: AgentRun): AgentRunPlanBoundRefusal | null {
    return readAgentRunBoundRefusal(run) ?? readAgentRunRestoreRefusal(run, readRestoredAgentRun(run));
}
