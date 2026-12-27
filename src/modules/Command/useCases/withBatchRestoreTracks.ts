import { type AppAction } from '#/utils/handlerContract';
import { isRoutingEditTargetingTrack } from '#/utils/isRoutingEditTargetingTrack';

type BatchHistoryMember = {
    readonly action: AppAction;
    readonly description?: { readonly inverseAction?: AppAction | null } | null;
};

type BatchRestoreTrackEntry = { trackId: string; trackIndex: number };

function resolveRestoreTrackBatchSiblings(
    inverseAction: Extract<AppAction, { type: 'restoreTrack' }>,
    preparedIndex: number,
    historyActions: readonly BatchHistoryMember[],
    batchRestoreTracks: readonly BatchRestoreTrackEntry[]
): BatchRestoreTrackEntry[] {
    const patches = inverseAction.payload.routingPatches;
    return batchRestoreTracks.filter((candidate) => {
        if (candidate.trackId === inverseAction.payload.trackId) {
            return true;
        }
        if (!patches.some((patch) => patch.trackId === candidate.trackId)) {
            return true;
        }
        const siblingIndex = historyActions.findIndex(
            (other, index) =>
                index > preparedIndex &&
                other.description?.inverseAction?.type === 'restoreTrack' &&
                other.description.inverseAction.payload.trackId === candidate.trackId
        );
        if (siblingIndex === -1) {
            return true;
        }
        return !historyActions
            .slice(preparedIndex + 1, siblingIndex)
            .some((intervening) => isRoutingEditTargetingTrack(intervening.action, candidate.trackId));
    });
}

/** Attaches `batchRestoreTracks` to a `restoreTrack` inverse, excluding siblings with intervening routing edits. */
export function withBatchRestoreTracks(
    inverseAction: AppAction | null,
    options: {
        readonly historyGroupId: string | undefined;
        readonly stableHistoryGroupId: string | undefined;
        readonly preparedIndex: number;
        readonly historyActions: readonly BatchHistoryMember[];
        readonly batchRestoreTracks: readonly BatchRestoreTrackEntry[];
    }
): AppAction | null {
    const { historyGroupId, stableHistoryGroupId, preparedIndex, historyActions, batchRestoreTracks } = options;
    if (
        inverseAction?.type !== 'restoreTrack' ||
        historyGroupId !== stableHistoryGroupId ||
        batchRestoreTracks.length <= 1
    ) {
        return inverseAction;
    }
    const filteredBatchRestoreTracks = resolveRestoreTrackBatchSiblings(
        inverseAction,
        preparedIndex,
        historyActions,
        batchRestoreTracks
    );
    if (filteredBatchRestoreTracks.length <= 1) {
        return inverseAction;
    }
    return {
        ...inverseAction,
        payload: {
            ...inverseAction.payload,
            batchRestoreTracks: filteredBatchRestoreTracks,
        },
    };
}
