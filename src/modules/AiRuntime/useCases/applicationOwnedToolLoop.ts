import {
    type ApplicationOwnedToolLoopOutcome,
    type RunApplicationOwnedToolLoopInput,
} from './applicationOwnedToolLoop/contracts';
import { createApplicationOwnedToolLoopState } from './applicationOwnedToolLoop/loopState';
import { runApplicationOwnedToolLoopTurn } from './applicationOwnedToolLoop/loopTurn';

export {
    APPLICATION_OWNED_TOOL_LOOP_LIMITS,
    ApplicationOwnedToolLoopRequestError,
} from './applicationOwnedToolLoop/contracts';
export type { ApplicationOwnedToolLoopOutcome } from './applicationOwnedToolLoop/contracts';
export type { ApplicationToolReceipt } from '../models/ApplicationOwnedTool';

export async function runApplicationOwnedToolLoop(
    input: RunApplicationOwnedToolLoopInput
): Promise<ApplicationOwnedToolLoopOutcome> {
    const state = createApplicationOwnedToolLoopState(input);
    for (let turn = 1; turn <= state.limits.maxTurns; turn += 1) {
        const outcome = await runApplicationOwnedToolLoopTurn(state, turn);
        if (outcome !== null) {
            return outcome;
        }
    }
    return {
        status: 'rejected',
        reason: 'Provider exhausted the bounded application tool-loop turns.',
        receipts: state.receipts,
        turns: state.limits.maxTurns,
    };
}
