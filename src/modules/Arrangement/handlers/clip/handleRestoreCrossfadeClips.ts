import { createHandler } from '#/utils/createHandler';

import { type Clip } from '../../models/Track';
import { captureClipAudioSource, type ClipAudioSourceFields } from '../../useCases/clipEditing/clipAudioSourceFields';
import { isSameClipAudioSource } from '../../useCases/clipEditing/isSameClipAudioSource';
import { restoreCrossfadeClips } from '../../useCases/clipEditing/restoreCrossfadeClips';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';

import { isRestoreCrossfadeClipsPayload } from './isCrossfadeClipsSessionEntry';

type PartialFadeOutCapture = { fadeOutStartGain?: number; fadeOutEndGain?: number };
type PartialFadeInCapture = { fadeInStartGain?: number; fadeInEndGain?: number };

type ReadCrossfadeSnapshotInput = {
    clipA: Clip;
    clipB: Clip;
};

function readPartialFadeOut(clip: Clip): PartialFadeOutCapture | undefined {
    if (clip.fadeOutStartGain === undefined && clip.fadeOutEndGain === undefined) {
        return undefined;
    }
    const out: PartialFadeOutCapture = {};
    if (clip.fadeOutStartGain !== undefined) {
        out.fadeOutStartGain = clip.fadeOutStartGain;
    }
    if (clip.fadeOutEndGain !== undefined) {
        out.fadeOutEndGain = clip.fadeOutEndGain;
    }
    return out;
}

function readPartialFadeIn(clip: Clip): PartialFadeInCapture | undefined {
    if (clip.fadeInStartGain === undefined && clip.fadeInEndGain === undefined) {
        return undefined;
    }
    const entry: PartialFadeInCapture = {};
    if (clip.fadeInStartGain !== undefined) {
        entry.fadeInStartGain = clip.fadeInStartGain;
    }
    if (clip.fadeInEndGain !== undefined) {
        entry.fadeInEndGain = clip.fadeInEndGain;
    }
    return entry;
}

function readCrossfadeSnapshot({ clipA, clipB }: ReadCrossfadeSnapshotInput) {
    const snapshot: {
        clipAEndBeat: number;
        clipAFadeOutBeats: number;
        clipBStartBeat: number;
        clipBFadeInBeats: number;
        clipBAudioOffsetBeats?: number;
        clipBMidiOffsetBeats?: number;
        clipBLoopOriginBeat?: number;
        clipBAudioSource?: ClipAudioSourceFields;
        clipAPartialFadeOut?: PartialFadeOutCapture;
        clipBPartialFadeIn?: PartialFadeInCapture;
    } = {
        clipAEndBeat: clipA.endBeat,
        clipAFadeOutBeats: clipA.fadeOutBeats,
        clipBStartBeat: clipB.startBeat,
        clipBFadeInBeats: clipB.fadeInBeats,
    };
    if (clipB.audioOffsetBeats !== undefined) {
        snapshot.clipBAudioOffsetBeats = clipB.audioOffsetBeats;
    }
    if (clipB.midiOffsetBeats !== undefined) {
        snapshot.clipBMidiOffsetBeats = clipB.midiOffsetBeats;
    }
    if (clipB.loopOriginBeat !== undefined) {
        snapshot.clipBLoopOriginBeat = clipB.loopOriginBeat;
    }
    const audioSource = captureClipAudioSource(clipB);
    if (audioSource) {
        snapshot.clipBAudioSource = audioSource;
    }
    const clipAPartialFadeOut = readPartialFadeOut(clipA);
    if (clipAPartialFadeOut) {
        snapshot.clipAPartialFadeOut = clipAPartialFadeOut;
    }
    const clipBPartialFadeIn = readPartialFadeIn(clipB);
    if (clipBPartialFadeIn) {
        snapshot.clipBPartialFadeIn = clipBPartialFadeIn;
    }
    return snapshot;
}

type SnapshotsMatchInput = {
    left: ReturnType<typeof readCrossfadeSnapshot>;
    right: ReturnType<typeof readCrossfadeSnapshot>;
};

// A legacy capture names no clock; one recorded with it must find it unchanged.
function audioSourcesMatch({ left, right }: SnapshotsMatchInput) {
    return (
        right.clipBAudioSource === undefined ||
        isSameClipAudioSource(left.clipBAudioSource ?? {}, right.clipBAudioSource)
    );
}

function partialFadeOutMatches(
    left: PartialFadeOutCapture | undefined,
    right: PartialFadeOutCapture | undefined
): boolean {
    if (right === undefined) {
        return true;
    }
    return left?.fadeOutStartGain === right.fadeOutStartGain && left?.fadeOutEndGain === right.fadeOutEndGain;
}

function partialFadeInMatches(
    left: PartialFadeInCapture | undefined,
    right: PartialFadeInCapture | undefined
): boolean {
    if (right === undefined) {
        return true;
    }
    return left?.fadeInStartGain === right.fadeInStartGain && left?.fadeInEndGain === right.fadeInEndGain;
}

// The anchor is deliberately absent from the comparison: a legacy expected
// snapshot carries no anchor field while the live clip may hold one a later
// edit minted, and comparing the two would refuse every legacy entry's undo.
// The anchor rides in the replacement alone (#5198).
function snapshotsMatch({ left, right }: SnapshotsMatchInput) {
    return (
        left.clipAEndBeat === right.clipAEndBeat &&
        left.clipAFadeOutBeats === right.clipAFadeOutBeats &&
        left.clipBStartBeat === right.clipBStartBeat &&
        left.clipBFadeInBeats === right.clipBFadeInBeats &&
        left.clipBAudioOffsetBeats === right.clipBAudioOffsetBeats &&
        left.clipBMidiOffsetBeats === right.clipBMidiOffsetBeats &&
        audioSourcesMatch({ left, right }) &&
        partialFadeOutMatches(left.clipAPartialFadeOut, right.clipAPartialFadeOut) &&
        partialFadeInMatches(left.clipBPartialFadeIn, right.clipBPartialFadeIn)
    );
}

function findCrossfadePairOwners(clipAId: string, clipBId: string) {
    if (clipAId === clipBId) {
        return null;
    }
    const tracks = getTrackStoreState()?.tracks ?? [];
    const trackA = tracks.find((track) => track.clips.some((clip) => clip.id === clipAId));
    const trackB = tracks.find((track) => track.clips.some((clip) => clip.id === clipBId));
    const clipA = trackA?.clips.find((clip) => clip.id === clipAId);
    const clipB = trackB?.clips.find((clip) => clip.id === clipBId);
    if (!trackA || !trackB || !clipA || !clipB) {
        return null;
    }
    return { trackA, clipA, trackB, clipB };
}

function crossfadeRestoreMatches(action: {
    payload: {
        clipAId: string;
        clipBId: string;
        expected: ReturnType<typeof readCrossfadeSnapshot>;
    };
}): boolean {
    const owners = findCrossfadePairOwners(action.payload.clipAId, action.payload.clipBId);
    if (!owners) {
        return false;
    }
    const { trackA, clipA, trackB, clipB } = owners;
    if (trackA.frozen === true || trackB.frozen === true || clipA.locked || clipB.locked) {
        return false;
    }
    return snapshotsMatch({ left: readCrossfadeSnapshot({ clipA, clipB }), right: action.payload.expected });
}

export const handleRestoreCrossfadeClips = createHandler<'restoreCrossfadeClips'>({
    canReportConflict: true,
    canReapplyAfterDivergence: () => true,
    validate: crossfadeRestoreMatches,
    execute: (action) => {
        if (!crossfadeRestoreMatches(action)) {
            return { status: 'conflict' };
        }
        const owners = findCrossfadePairOwners(action.payload.clipAId, action.payload.clipBId);
        if (!owners) {
            return { status: 'conflict' };
        }
        const { clipA, clipB } = owners;
        const written = restoreCrossfadeClips({
            clipAId: clipA.id,
            clipBId: clipB.id,
            replacement: action.payload.replacement,
        });
        if (written) {
            return { status: 'written' };
        }
        const current = findCrossfadePairOwners(action.payload.clipAId, action.payload.clipBId);
        if (
            current &&
            snapshotsMatch({
                left: readCrossfadeSnapshot({ clipA: current.clipA, clipB: current.clipB }),
                right: action.payload.replacement,
            })
        ) {
            return { status: 'no-write' };
        }
        return { status: 'conflict' };
    },
    describe: () => ({ label: 'Restore crossfade clips', inverseAction: null }),
    isNoop: (action) => {
        const clips = getTrackStoreState()?.tracks.flatMap((track) => track.clips) ?? [];
        const clipA = clips.find((clip) => clip.id === action.payload.clipAId);
        const clipB = clips.find((clip) => clip.id === action.payload.clipBId);
        if (!clipA || !clipB) {
            return false;
        }
        return snapshotsMatch({ left: readCrossfadeSnapshot({ clipA, clipB }), right: action.payload.replacement });
    },
    validateSessionActionArguments: isRestoreCrossfadeClipsPayload,
    undoable: false,
});
