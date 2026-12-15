import { type Track } from '#/modules/Arrangement/stores';

import { type AudioGraphCommand } from '../../models/AudioGraphBackend';

import { shouldCreateOfflineStrip } from './shouldCreateOfflineStrip';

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

/**
 * Build a silent, device-free strip command for a disabled output sink.
 * Both `muted` and `soloGated` are forced true so nothing routed into it
 * can reach the mix.
 */
export function createDisabledSinkStripCommand(track: Track): AudioGraphCommand {
    const shared = {
        name: track.name,
        devices: [],
        state: {
            gain: 0,
            pan: 0,
            muted: true,
            soloGated: true,
            vcaMultiplier: 1,
        },
        honorMuted: true,
        contributesAudio: false,
    } as const;

    return track.kind === 'bus'
        ? { kind: 'create-bus-strip', busId: track.id, ...shared }
        : { kind: 'create-track-strip', trackId: track.id, ...shared };
}

/**
 * Expand enabled bus/track strip ID sets with disabled sink IDs for output
 * routing (`resolveOutputTarget`), keeping send-bus admission on the enabled set.
 */
export function expandRoutingStripIds(
    busIds: ReadonlySet<string>,
    trackIds: ReadonlySet<string>,
    disabledSinks: readonly Track[]
): Readonly<{ routingBusIds: ReadonlySet<string>; routingTrackIds: ReadonlySet<string> }> {
    const routingBusIds = new Set(busIds);
    const routingTrackIds = new Set(trackIds);
    for (const sink of disabledSinks) {
        if (sink.kind === 'bus') {
            routingBusIds.add(sink.id);
        } else {
            routingTrackIds.add(sink.id);
        }
    }
    return { routingBusIds, routingTrackIds };
}
