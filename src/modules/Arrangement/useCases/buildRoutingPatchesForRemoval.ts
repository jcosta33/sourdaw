import { type RestoreTrackPayloadSnapshot } from '../events/arrangementTrackSnapshots';
import { type Track } from '../models/Track';
import { reconcileRoutingAfterRemoval } from '../services/reconcileRoutingAfterRemoval';

/**
 * Computes routing patches for every remaining track whose output or sends reference
 * the removed track, based on the routing state of `remainingTracks`.
 */
export function buildRoutingPatchesForRemoval(options: {
    readonly removedTrackId: string;
    readonly removedOutputId: string | undefined;
    readonly remainingTracks: readonly Track[];
}): RestoreTrackPayloadSnapshot['routingPatches'] {
    const { removedTrackId, removedOutputId, remainingTracks } = options;
    const reconciledTracks = reconcileRoutingAfterRemoval({
        removedTrackId,
        removedOutputId,
        remainingTracks: [...remainingTracks],
    }).tracks;
    const reconciledById = new Map(reconciledTracks.map((candidate) => [candidate.id, candidate]));
    return structuredClone(
        remainingTracks
            .filter(
                (candidate) =>
                    candidate.outputId === removedTrackId ||
                    candidate.sends.some((send) => send.busId === removedTrackId)
            )
            .map((candidate) => {
                const reconciled = reconciledById.get(candidate.id);
                if (!reconciled) {
                    throw new Error(`Missing reconciled routing state for track: ${candidate.id}`);
                }
                return {
                    trackId: candidate.id,
                    expected: { outputId: reconciled.outputId, sends: reconciled.sends },
                    replacement: { outputId: candidate.outputId, sends: candidate.sends },
                };
            })
    );
}
