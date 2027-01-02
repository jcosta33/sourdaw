import { deriveEffectiveAudibility, type SoloMode, type Track } from '#/modules/Arrangement/stores';

/**
 * Resolves the live native solo gates and send-audition feeder masks over the
 * built strips using the ambiguous-owner guard (#593) and `deriveEffectiveAudibility`.
 */
export function resolveNativeLiveSoloState({
    projectTracks,
    stripTracks,
    soloMode,
    sidechainRoutes,
}: Readonly<{
    projectTracks: readonly Track[];
    stripTracks: readonly Track[];
    soloMode: SoloMode;
    sidechainRoutes?: readonly { sourceTrackId: string; targetTrackId: string }[];
}>): Readonly<{
    soloGatedTrackIds: ReadonlySet<string>;
    directOutputMutedTrackIds: ReadonlySet<string>;
    allowedSendBusIdsByTrackId: ReadonlyMap<string, ReadonlySet<string>>;
}> {
    // The live solo path's ambiguous-owner guard (#593): a track id appearing
    // more than once in the document has no unambiguous solo owner, so it can
    // neither engage nor answer solo.
    const stripTrackIds = new Set(
        stripTracks
            .filter((track) => projectTracks.filter((candidate) => candidate.id === track.id).length === 1)
            .map((track) => track.id)
    );
    const { soloGatedByTrackId, sendAudition } = deriveEffectiveAudibility({
        tracks: projectTracks,
        soloMode,
        stripTrackIds,
        sidechainRoutes,
    });
    const soloGatedTrackIds = new Set(
        stripTracks
            .filter(
                (track) =>
                    (soloGatedByTrackId.get(track.id) ?? false) && !sendAudition.ungatedFeederTrackIds.has(track.id)
            )
            .map((track) => track.id)
    );
    const directOutputMutedTrackIds = new Set(
        stripTracks.filter((track) => sendAudition.directOutputMutedTrackIds.has(track.id)).map((track) => track.id)
    );
    return {
        soloGatedTrackIds,
        directOutputMutedTrackIds,
        allowedSendBusIdsByTrackId: sendAudition.allowedSendBusIdsByTrackId,
    };
}
