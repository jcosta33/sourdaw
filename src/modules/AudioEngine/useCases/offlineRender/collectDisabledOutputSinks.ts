import { type Track } from '#/modules/Arrangement/stores';

import { shouldCreateOfflineStrip } from './shouldCreateOfflineStrip';

function indexUnambiguousDisabledTracks(
    projectTracks: readonly Track[],
    stripIds: ReadonlySet<string>
): ReadonlyMap<string, Track> {
    const idCounts = new Map<string, number>();
    for (const track of projectTracks) {
        idCounts.set(track.id, (idCounts.get(track.id) ?? 0) + 1);
    }

    const disabledById = new Map<string, Track>();
    for (const track of projectTracks) {
        if (
            idCounts.get(track.id) === 1 &&
            track.disabled &&
            !stripIds.has(track.id) &&
            shouldCreateOfflineStrip(track)
        ) {
            disabledById.set(track.id, track);
        }
    }
    return disabledById;
}

/**
 * Collect unambiguous disabled tracks referenced by `outputId` on `stripTracks`
 * so renderers and live topology can build silent sink strips for them instead
 * of letting `resolveOutputTarget` fall back to `master`.
 */
export function collectDisabledOutputSinks(
    stripTracks: readonly Track[],
    projectTracks: readonly Track[]
): readonly Track[] {
    const stripIds = new Set(stripTracks.map((track) => track.id));
    const disabledById = indexUnambiguousDisabledTracks(projectTracks, stripIds);
    const sinksById = new Map<string, Track>();

    for (const track of stripTracks) {
        const { outputId } = track;
        if (!outputId || outputId === 'hw_out' || sinksById.has(outputId)) {
            continue;
        }
        const target = disabledById.get(outputId);
        if (target) {
            sinksById.set(outputId, target);
        }
    }

    return [...sinksById.values()];
}
