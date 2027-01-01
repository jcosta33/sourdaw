import { type Track } from '#/modules/Arrangement/stores';
import { getHeldClips } from '#/modules/Arrangement/useCases';
import { type CommittedLoopStation } from '#/utils/loopStationProjectData';

import { type MissingMediaItem } from '../../../stores/missingMediaStore';

export function collectMissingMedia(
    tracks: readonly Track[],
    hasBuffer: (bufferId: string) => boolean,
    loopSlots: CommittedLoopStation['slots'] = []
): MissingMediaItem[] {
    const items: MissingMediaItem[] = [];
    for (const track of tracks) {
        for (const clip of getHeldClips(track)) {
            if (clip.type !== 'audio' || !clip.audioBufferId) {
                continue;
            }
            if (hasBuffer(clip.audioBufferId)) {
                continue;
            }
            items.push({
                bufferId: clip.audioBufferId,
                clipId: clip.id,
                kind: 'clip',
                label: clip.name,
                trackId: track.id,
                trackName: track.name,
            });
        }

        if (track.freezeState.status !== 'frozen' || !track.freezeState.frozenBufferId) {
            continue;
        }
        if (hasBuffer(track.freezeState.frozenBufferId)) {
            continue;
        }
        items.push({
            bufferId: track.freezeState.frozenBufferId,
            kind: 'frozenTrack',
            label: `Frozen track ${track.name}`,
            trackId: track.id,
            trackName: track.name,
        });
    }

    return [...items, ...collectMissingLoopSlots(tracks, hasBuffer, loopSlots)];
}

function collectMissingLoopSlots(
    tracks: readonly Track[],
    hasBuffer: (bufferId: string) => boolean,
    loopSlots: CommittedLoopStation['slots']
): MissingMediaItem[] {
    const items: MissingMediaItem[] = [];
    for (const slot of loopSlots) {
        if (hasBuffer(slot.audioBufferId)) {
            continue;
        }
        const track = tracks.find((candidate) => candidate.id === slot.trackId);
        items.push({
            kind: 'loopStationSlot',
            slotId: slot.id,
            bufferId: slot.audioBufferId,
            label: `Loop Station slot ${String(slot.row + 1)}`,
            trackId: slot.trackId,
            trackName: track?.name ?? slot.trackId,
        });
    }

    return items;
}
