import { resolveMidiOutputDestinationTrack } from '#/utils/midiOutputRouting';

import { isMidiTransformDevice } from '../deviceCapabilities/isMidiTransformDevice';

import type { Track } from '#/modules/Arrangement/stores';

type DestinationSourceSelection = {
    destinationTrack: Track;
    stripTracks: readonly Track[];
    bakedStripIds: ReadonlySet<string>;
    honorMuted: boolean;
};

function isRoutedDestinationSourceTrack(input: {
    candidate: Track;
    destinationTrack: Track;
    stripTracks: readonly Track[];
    bakedStripIds: ReadonlySet<string>;
    honorMuted: boolean;
}): boolean {
    const { candidate, destinationTrack, stripTracks, bakedStripIds, honorMuted } = input;
    if (
        candidate.id === destinationTrack.id ||
        candidate.kind !== 'midi' ||
        candidate.disabled ||
        (honorMuted && candidate.muted) ||
        bakedStripIds.has(candidate.id)
    ) {
        return false;
    }
    if (!candidate.midiOutputTrackId) {
        return false;
    }
    if (candidate.devices.some((device) => isMidiTransformDevice(device.type))) {
        return false;
    }
    return resolveMidiOutputDestinationTrack(stripTracks, candidate)?.id === destinationTrack.id;
}

export function collectDestinationSourceTracks({
    destinationTrack,
    stripTracks,
    bakedStripIds,
    honorMuted,
}: DestinationSourceSelection): Track[] {
    const sourceTracks: Track[] = [];
    if (!destinationTrack.midiOutputTrackId) {
        sourceTracks.push(destinationTrack);
    }
    for (const candidate of stripTracks) {
        if (
            isRoutedDestinationSourceTrack({
                candidate,
                destinationTrack,
                stripTracks,
                bakedStripIds,
                honorMuted,
            })
        ) {
            sourceTracks.push(candidate);
        }
    }
    return sourceTracks;
}
