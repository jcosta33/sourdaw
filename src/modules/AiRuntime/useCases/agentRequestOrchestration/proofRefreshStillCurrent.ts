import { type PendingAppActionConfirmation } from '../../stores/pendingActionConfirmationStore';

export function proofRefreshStillCurrent(
    live: PendingAppActionConfirmation,
    runIsTerminal: boolean,
    confirmation: PendingAppActionConfirmation
): boolean {
    return (
        live.status === 'proposed' &&
        live.supersededBy === null &&
        live.approvalSnapshot.metricGoalState === confirmation.approvalSnapshot.metricGoalState &&
        !runIsTerminal
    );
}

