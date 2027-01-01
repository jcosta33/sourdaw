import { type PendingAppActionConfirmation } from '../../stores/pendingActionConfirmationStore';
import { readMidiNoteEditApprovalRefusal } from '../readMidiNoteEditApprovalRefusal';

import { type ReproposePendingChatActionsResult } from './types';

function holdsPreparedStemResources(actions: PendingAppActionConfirmation['actions']): boolean {
    return actions.some((action) => action.type === 'importStemSet' && action.payload.stems.length > 0);
}

function readReproposalMidiRefusal(
    confirmation: PendingAppActionConfirmation
): Extract<ReproposePendingChatActionsResult, { status: 'rejected' }> | null {
    const reason = readMidiNoteEditApprovalRefusal(confirmation.approvalSnapshot.actions, confirmation.projectRevision);
    return reason === null ? null : { status: 'rejected', reason };
}

const TERMINAL_RUN_PHASES = new Set(['completed', 'failed', 'cancelled', 'partially-completed']);

export const reproposalSupport = {
    holdsPreparedStemResources,
    readReproposalMidiRefusal,
    TERMINAL_RUN_PHASES,
};
