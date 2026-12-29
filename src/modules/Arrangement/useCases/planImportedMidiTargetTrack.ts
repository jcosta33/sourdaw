import { collectTrackClipIds } from '../services/collectTrackClipIds';
import { type Clip, type Track, type TrackStoreState } from '../stores/trackStore';

import { isClipDropCompatible } from './clip/isClipDropCompatible';
import { getNextClipId } from './getNextClipId';

const MAX_TARGET_CLIP_ID_ATTEMPTS = 8;

type TargetTrackMidiClipInput = {
    targetTrackId: string;
    clipId: string;
    name: string;
    endBeat: number;
};

export function findCompatibleMidiTargetTrack(
    state: TrackStoreState | null,
    targetTrackId: string | undefined
): Track | null {
    if (!state || !targetTrackId) {
        return null;
    }

    const target = state.tracks.find((track) => track.id === targetTrackId);
    if (!target || !isClipDropCompatible('midi', target.kind)) {
        return null;
    }

    return target;
}

export function isProjectClipIdAvailable(state: TrackStoreState, clipId: string): boolean {
    if (state.ghostClips?.some((clip) => clip.id === clipId) === true) {
        return false;
    }

    return !state.tracks.some((track) => collectTrackClipIds(track).includes(clipId));
}

export function allocateTargetTrackClipId(state: TrackStoreState): string | null {
    for (let attempt = 0; attempt < MAX_TARGET_CLIP_ID_ATTEMPTS; attempt += 1) {
        const candidate = getNextClipId();
        if (isProjectClipIdAvailable(state, candidate)) {
            return candidate;
        }
    }

    return null;
}

export function createTargetTrackMidiClip({ targetTrackId, clipId, name, endBeat }: TargetTrackMidiClipInput): Clip {
    return {
        id: clipId,
        trackId: targetTrackId,
        name,
        startBeat: 0,
        endBeat,
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '',
        locked: false,
        muted: false,
    };
}

export function canInsertClipOnTargetTrack(
    state: TrackStoreState | null,
    targetTrackId: string,
    clipId: string
): boolean {
    if (!state || !findCompatibleMidiTargetTrack(state, targetTrackId)) {
        return false;
    }

    return isProjectClipIdAvailable(state, clipId);
}

export function withClipAppendedToTargetTrack(
    state: TrackStoreState,
    targetTrackId: string,
    clip: Clip
): TrackStoreState {
    return {
        ...state,
        tracks: state.tracks.map((track) => {
            if (track.id !== targetTrackId) {
                return track;
            }
            return { ...track, clips: [...track.clips, clip] };
        }),
    };
}

export function withClipRemovedFromTargetTrack(
    state: TrackStoreState,
    targetTrackId: string,
    clipId: string
): TrackStoreState {
    return {
        ...state,
        tracks: state.tracks.map((track) => {
            if (track.id !== targetTrackId) {
                return track;
            }
            return { ...track, clips: track.clips.filter((clip) => clip.id !== clipId) };
        }),
    };
}
