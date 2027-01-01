import { clearClipPitchAnalysis } from '#/modules/Knead/useCases';

import { resolveEligibleClipWriteTarget } from '../stores/resolveEligibleClipWriteTarget';
import { type Clip, type Track, type TrackStoreState, trackStore } from '../stores/trackStore';

type ExpectedClipAudioSource = Readonly<{
    audioBufferId: string | undefined;
    trackId?: string;
    trackKind?: Track['kind'];
    activeAlternativeId?: string;
}>;

function matchesExpectedClipSource(track: Track, clip: Clip, expectedSource: ExpectedClipAudioSource): boolean {
    if (clip.audioBufferId !== expectedSource.audioBufferId) {
        return false;
    }
    if (
        expectedSource.trackId !== undefined &&
        (track.id !== expectedSource.trackId || clip.trackId !== expectedSource.trackId)
    ) {
        return false;
    }
    if (expectedSource.trackKind !== undefined && track.kind !== expectedSource.trackKind) {
        return false;
    }
    if (
        Object.hasOwn(expectedSource, 'activeAlternativeId') &&
        track.activeAlternativeId !== expectedSource.activeAlternativeId
    ) {
        return false;
    }
    return true;
}

function collectReplacedClipIds(
    state: TrackStoreState,
    clipId: string,
    expectedSource?: ExpectedClipAudioSource
): Set<string> | null {
    // Without expectedSource, the match accepts either the clip id or its previous
    // buffer id; collect the real clip ids up front so their now-stale pitch contours
    // can be dropped after the swap (contours key on clip id, not buffer id).
    const replacedClipIds = new Set<string>();
    try {
        for (const track of state.tracks) {
            for (const clip of track.clips) {
                let matches = false;
                if (expectedSource !== undefined) {
                    matches = clip.id === clipId;
                } else {
                    matches = clip.id === clipId || clip.audioBufferId === clipId;
                }
                if (!matches) {
                    continue;
                }
                if (clip.type !== 'audio') {
                    return null;
                }
                if (clip.locked || track.frozen || track.freezeState.status !== 'unfrozen') {
                    return null;
                }
                if (expectedSource !== undefined && !matchesExpectedClipSource(track, clip, expectedSource)) {
                    return null;
                }
                replacedClipIds.add(clip.id);
            }
        }
    } catch {
        return null;
    }
    return replacedClipIds;
}

function areReplacedTargetsEligible(
    replacedClipIds: ReadonlySet<string>,
    state: TrackStoreState,
    expectedSource?: ExpectedClipAudioSource
): boolean {
    for (const replacedClipId of replacedClipIds) {
        const target = resolveEligibleClipWriteTarget({ clipId: replacedClipId }, state);
        if (target.status !== 'eligible' || !('clipId' in target)) {
            return false;
        }
        if (expectedSource?.trackId !== undefined && target.trackId !== expectedSource.trackId) {
            return false;
        }
    }
    return true;
}

/**
 * Replace the audio buffer ID on a clip. Used when dropping a new audio file
 * onto a waveform editor to swap the clip's source audio.
 */
export function replaceClipAudioBuffer(
    clipId: string,
    newBufferId: string,
    expectedSource?: ExpectedClipAudioSource
): boolean {
    if (newBufferId.length === 0) {
        return false;
    }

    if (expectedSource !== undefined && clipId.length === 0) {
        return false;
    }

    const state = trackStore.value;
    if (!state) {
        return false;
    }

    const replacedClipIds = collectReplacedClipIds(state, clipId, expectedSource);
    if (!replacedClipIds || replacedClipIds.size === 0) {
        return false;
    }
    if (expectedSource !== undefined && replacedClipIds.size !== 1) {
        return false;
    }

    if (!areReplacedTargetsEligible(replacedClipIds, state, expectedSource)) {
        return false;
    }

    const tracks = state.tracks.map((track) => {
        if (!track.clips.some((candidate) => replacedClipIds.has(candidate.id))) {
            return track;
        }
        const clips = track.clips.map((candidate) => {
            if (!replacedClipIds.has(candidate.id)) {
                return candidate;
            }
            return { ...candidate, audioBufferId: newBufferId };
        });
        return { ...track, clips };
    });
    trackStore.set({
        ...state,
        tracks,
    });

    // New source audio invalidates the whole pitch analysis, contour and blobs
    // alike. Both have to go: the blobs are the previous audio's live pitch shift,
    // which the Knead worklet would keep applying to the file just dropped in, and
    // while they stand the editor treats the clip as already analysed and never
    // re-runs on the new audio.
    for (const replacedClipId of replacedClipIds) {
        clearClipPitchAnalysis(replacedClipId);
    }
    return true;
}
