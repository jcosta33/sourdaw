import { type ConfirmUserOptions } from '#/utils/Notification/confirmUser';

import { getHeldClips } from '../models/TrackAlternativeClips';

type ClipIdentity = { id: string };

type RemovableTrack = {
    name: string;
    clips: readonly ClipIdentity[];
    devices: readonly unknown[];
    activeAlternativeId: string;
    alternatives: readonly { id: string; clips: readonly ClipIdentity[] }[];
};

function countOf(count: number, noun: string): string {
    return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** Names only what the track has, counting every clip that goes with it, those of other alternatives included. */
function describeContents(track: RemovableTrack): string | undefined {
    const clipCount = new Set(getHeldClips(track).map((clip) => clip.id)).size;
    const deviceCount = track.devices.length;
    const contents: string[] = [];
    if (clipCount > 0) {
        contents.push(countOf(clipCount, 'clip'));
    }
    if (deviceCount > 0) {
        contents.push(countOf(deviceCount, 'device'));
    }
    if (contents.length === 0) {
        return undefined;
    }
    return `and what is on it: ${contents.join(' and ')}`;
}

/** The question every delete of a track asks, so that it reads the same wherever it is asked. */
export function describeTrackRemoval(track: RemovableTrack): ConfirmUserOptions {
    return {
        title: `Delete “${track.name}”?`,
        fate: {
            removes: { what: 'The track', detail: describeContents(track) },
            undo: 'Brings it all back, until you leave this arrangement, branch or project',
        },
        confirmLabel: 'Delete track',
        variant: 'danger',
    };
}
