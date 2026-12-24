import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

import { changesTempo } from '../../models/ChangesTempoByActionType';
import { type Clip } from '../../models/Track';
import { captureClipAudioSource, type ClipAudioSourceFields } from '../../useCases/clipEditing/clipAudioSourceFields';
import { consumedStretchFactor } from '../../useCases/clipEditing/consumedStretchFactor';
import { crossfadeClipBLoopOriginEntry } from '../../useCases/clipEditing/crossfadeClipBLoopOriginEntry';
import { crossfadeClips, DEFAULT_CROSSFADE_BEATS } from '../../useCases/clipEditing/crossfadeClips';
import { findCrossfadePair } from '../../useCases/clipEditing/findCrossfadePair';
import { resolveCrossfadeClipB } from '../../useCases/clipEditing/resolveCrossfadeClipB';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { liveTempoTimeline } from '../../useCases/liveTempoTimeline';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { isCrossfadeClipsSessionEntry } from './isCrossfadeClipsSessionEntry';
import { touchesClip } from './readPlannedClip';

function isValidCrossfadeGeometry(
    clipAEndBeat: number,
    clipBStartBeat: number,
    overlap: number,
    newClipBAudioOffsetBeats?: number,
    newClipBMidiOffsetBeats?: number
): boolean {
    if (
        !Number.isFinite(clipAEndBeat) ||
        !Number.isFinite(clipBStartBeat) ||
        !Number.isFinite(overlap) ||
        overlap < 0
    ) {
        return false;
    }
    if (newClipBAudioOffsetBeats !== undefined && !Number.isFinite(newClipBAudioOffsetBeats)) {
        return false;
    }
    if (newClipBMidiOffsetBeats !== undefined && !Number.isFinite(newClipBMidiOffsetBeats)) {
        return false;
    }
    return true;
}

function capturePreviousCrossfadeAudioSource(clip: Clip, next: ClipAudioSourceFields | undefined) {
    const previous = captureClipAudioSource(clip);
    if (previous || next) {
        return { clipBAudioSource: previous ?? {} };
    }
    return {};
}

function readPartialFadeOut(clip: Clip): { fadeOutStartGain?: number; fadeOutEndGain?: number } | undefined {
    if (clip.fadeOutStartGain === undefined && clip.fadeOutEndGain === undefined) {
        return undefined;
    }
    const out: { fadeOutStartGain?: number; fadeOutEndGain?: number } = {};
    if (clip.fadeOutStartGain !== undefined) {
        out.fadeOutStartGain = clip.fadeOutStartGain;
    }
    if (clip.fadeOutEndGain !== undefined) {
        out.fadeOutEndGain = clip.fadeOutEndGain;
    }
    return out;
}

function readPartialFadeIn(clip: Clip): { fadeInStartGain?: number; fadeInEndGain?: number } | undefined {
    if (clip.fadeInStartGain === undefined && clip.fadeInEndGain === undefined) {
        return undefined;
    }
    const entry: { fadeInStartGain?: number; fadeInEndGain?: number } = {};
    if (clip.fadeInStartGain !== undefined) {
        entry.fadeInStartGain = clip.fadeInStartGain;
    }
    if (clip.fadeInEndGain !== undefined) {
        entry.fadeInEndGain = clip.fadeInEndGain;
    }
    return entry;
}

function attachPartialFadeSnapshots(
    clipA: Clip,
    clipB: Clip,
    previous: {
        clipAPartialFadeOut?: { fadeOutStartGain?: number; fadeOutEndGain?: number };
        clipBPartialFadeIn?: { fadeInStartGain?: number; fadeInEndGain?: number };
    },
    next: {
        clipAPartialFadeOut?: { fadeOutStartGain?: number; fadeOutEndGain?: number };
        clipBPartialFadeIn?: { fadeInStartGain?: number; fadeInEndGain?: number };
    }
): void {
    const clipAPartialFadeOut = readPartialFadeOut(clipA);
    if (clipAPartialFadeOut) {
        previous.clipAPartialFadeOut = clipAPartialFadeOut;
        next.clipAPartialFadeOut = {};
    }
    const clipBPartialFadeIn = readPartialFadeIn(clipB);
    if (clipBPartialFadeIn) {
        previous.clipBPartialFadeIn = clipBPartialFadeIn;
        next.clipBPartialFadeIn = {};
    }
}

function computeCrossfadeSnapshots(clipA: Clip, clipB: Clip, durationBeats: number) {
    const halfDuration = durationBeats / 2;
    const clipAEndBeat = clipA.endBeat + halfDuration;

    const stretchFactor = consumedStretchFactor(clipB);
    // The forward leg's own plan, so redo replays exactly what it writes.
    const clipBPlan = resolveCrossfadeClipB(clipB, halfDuration, liveTempoTimeline);
    if (!clipBPlan) {
        return null;
    }
    const clipBStartBeat = clipBPlan.startBeat;
    const newClipBAudioSource = clipBPlan.audioSource;
    const overlap = clipAEndBeat - clipBStartBeat;
    const clipBDelta = clipBStartBeat - clipB.startBeat;
    const contentDelta = clipBDelta * stretchFactor;
    let newClipBAudioOffsetBeats: number | undefined;
    if (clipB.audioOffsetBeats !== undefined) {
        newClipBAudioOffsetBeats = Math.max(Math.min(0, clipB.audioOffsetBeats), clipB.audioOffsetBeats + contentDelta);
    }
    let newClipBMidiOffsetBeats: number | undefined;
    if (clipB.midiOffsetBeats !== undefined) {
        newClipBMidiOffsetBeats = Math.max(0, clipB.midiOffsetBeats + clipBDelta);
    }

    if (
        !isValidCrossfadeGeometry(
            clipAEndBeat,
            clipBStartBeat,
            overlap,
            newClipBAudioOffsetBeats,
            newClipBMidiOffsetBeats
        )
    ) {
        return null;
    }

    const previous: {
        clipAEndBeat: number;
        clipAFadeOutBeats: number;
        clipBStartBeat: number;
        clipBFadeInBeats: number;
        clipBAudioOffsetBeats?: number;
        clipBMidiOffsetBeats?: number;
        clipBLoopOriginBeat?: number;
        clipBAudioSource?: ClipAudioSourceFields;
        clipAPartialFadeOut?: { fadeOutStartGain?: number; fadeOutEndGain?: number };
        clipBPartialFadeIn?: { fadeInStartGain?: number; fadeInEndGain?: number };
    } = {
        clipAEndBeat: clipA.endBeat,
        clipAFadeOutBeats: clipA.fadeOutBeats,
        clipBStartBeat: clipB.startBeat,
        clipBFadeInBeats: clipB.fadeInBeats,
        ...capturePreviousCrossfadeAudioSource(clipB, newClipBAudioSource),
    };
    if (clipB.audioOffsetBeats !== undefined) {
        previous.clipBAudioOffsetBeats = clipB.audioOffsetBeats;
    }
    if (clipB.midiOffsetBeats !== undefined) {
        previous.clipBMidiOffsetBeats = clipB.midiOffsetBeats;
    }
    if (clipB.loopOriginBeat !== undefined) {
        previous.clipBLoopOriginBeat = clipB.loopOriginBeat;
    }

    const next: {
        clipAEndBeat: number;
        clipAFadeOutBeats: number;
        clipBStartBeat: number;
        clipBFadeInBeats: number;
        clipBAudioOffsetBeats?: number;
        clipBMidiOffsetBeats?: number;
        clipBLoopOriginBeat?: number;
        clipBAudioSource?: ClipAudioSourceFields;
        clipAPartialFadeOut?: { fadeOutStartGain?: number; fadeOutEndGain?: number };
        clipBPartialFadeIn?: { fadeInStartGain?: number; fadeInEndGain?: number };
    } = {
        clipAEndBeat,
        clipAFadeOutBeats: overlap,
        clipBStartBeat,
        clipBFadeInBeats: overlap,
    };
    attachPartialFadeSnapshots(clipA, clipB, previous, next);
    if (newClipBAudioOffsetBeats !== undefined) {
        next.clipBAudioOffsetBeats = newClipBAudioOffsetBeats;
    }
    if (newClipBMidiOffsetBeats !== undefined) {
        next.clipBMidiOffsetBeats = newClipBMidiOffsetBeats;
    }
    if (newClipBAudioSource) {
        next.clipBAudioSource = newClipBAudioSource;
    }
    if (clipB.loopOriginBeat !== undefined) {
        const shifted = crossfadeClipBLoopOriginEntry(
            clipB,
            clipBDelta,
            contentDelta,
            newClipBAudioSource !== undefined
        );
        next.clipBLoopOriginBeat = 'loopOriginBeat' in shifted ? shifted.loopOriginBeat : clipB.loopOriginBeat;
    }

    return { previous, next };
}

type CrossfadeClipsAction = Extract<AppAction, { type: 'crossfadeClips' }>;
type CrossfadeSnapshots = NonNullable<ReturnType<typeof computeCrossfadeSnapshots>>;
type CapturedCrossfadeState = {
    durationBeats: number;
    previous: CrossfadeSnapshots['previous'];
    next: CrossfadeSnapshots['next'];
};

const CROSSFADE_PRIOR_EDIT_REFUSAL =
    'Crossfade clips must not follow an earlier edit of either clip or the tempo map in the same batch';

const capturedCrossfadeStates = new WeakMap<object, CapturedCrossfadeState>();

function priorActionInvalidatesCrossfade(clipA: Clip, clipB: Clip, context?: HandlerValidationContext): boolean {
    if (!context || context.actionIndex <= 0) {
        return false;
    }
    return context.actions
        .slice(0, context.actionIndex)
        .some((prior) => changesTempo(prior.type) || touchesClip(prior, clipA) || touchesClip(prior, clipB));
}

function capturedCrossfadeMatchesPair(clipA: Clip, clipB: Clip, captured: CapturedCrossfadeState): boolean {
    const liveSnapshots = computeCrossfadeSnapshots(clipA, clipB, captured.durationBeats);
    return liveSnapshots !== null && valuesEqual(liveSnapshots, { previous: captured.previous, next: captured.next });
}

function findEligibleCrossfadePair(
    clipAId: string,
    clipBId: string
): { pair: { clipA: Clip; clipB: Clip }; refusal: null } | { pair: null; refusal: string } {
    const tracks = getTrackStoreState()?.tracks ?? [];
    const pair = findCrossfadePair(tracks, clipAId, clipBId);
    if (!pair || pair.clipA.id === pair.clipB.id) {
        return { pair: null, refusal: 'Crossfade requires two distinct audio clips on the same track' };
    }
    const ownerTrack = tracks.find((track) => track.clips.some((clip) => clip.id === pair.clipA.id));
    if (ownerTrack?.frozen === true) {
        return { pair: null, refusal: `Track "${ownerTrack.id}" is frozen` };
    }
    if (pair.clipA.locked || pair.clipB.locked) {
        return { pair: null, refusal: 'Cannot crossfade locked clips' };
    }
    return { pair, refusal: null };
}

function findCrossfadeRefusal(action: CrossfadeClipsAction, context?: HandlerValidationContext): string | null {
    const durationBeats = action.payload.durationBeats ?? DEFAULT_CROSSFADE_BEATS;
    if (!Number.isFinite(durationBeats) || durationBeats < 0) {
        return 'Invalid crossfade duration';
    }
    const eligible = findEligibleCrossfadePair(action.payload.clipAId, action.payload.clipBId);
    if (eligible.pair === null) {
        return eligible.refusal;
    }
    if (priorActionInvalidatesCrossfade(eligible.pair.clipA, eligible.pair.clipB, context)) {
        return CROSSFADE_PRIOR_EDIT_REFUSAL;
    }
    if (!computeCrossfadeSnapshots(eligible.pair.clipA, eligible.pair.clipB, durationBeats)) {
        return 'Invalid crossfade geometry';
    }
    const captured = capturedCrossfadeStates.get(action);
    if (captured !== undefined && !capturedCrossfadeMatchesPair(eligible.pair.clipA, eligible.pair.clipB, captured)) {
        return 'Crossfade clips have changed';
    }
    return null;
}

function capturedCrossfadeMatchesLive(action: CrossfadeClipsAction, captured: CapturedCrossfadeState): boolean {
    const eligible = findEligibleCrossfadePair(action.payload.clipAId, action.payload.clipBId);
    if (eligible.pair === null) {
        return false;
    }
    return capturedCrossfadeMatchesPair(eligible.pair.clipA, eligible.pair.clipB, captured);
}

function capturedCrossfadeChangesClipA(
    previous: CrossfadeSnapshots['previous'],
    next: CrossfadeSnapshots['next']
): boolean {
    return (
        !Object.is(previous.clipAEndBeat, next.clipAEndBeat) ||
        !Object.is(previous.clipAFadeOutBeats, next.clipAFadeOutBeats)
    );
}

function capturedCrossfadeChangesClipB(
    previous: CrossfadeSnapshots['previous'],
    next: CrossfadeSnapshots['next']
): boolean {
    return (
        !Object.is(previous.clipBStartBeat, next.clipBStartBeat) ||
        !Object.is(previous.clipBFadeInBeats, next.clipBFadeInBeats) ||
        (next.clipBAudioOffsetBeats !== undefined &&
            !Object.is(previous.clipBAudioOffsetBeats, next.clipBAudioOffsetBeats)) ||
        (next.clipBMidiOffsetBeats !== undefined &&
            !Object.is(previous.clipBMidiOffsetBeats, next.clipBMidiOffsetBeats)) ||
        (next.clipBAudioSource !== undefined &&
            !Object.is(previous.clipBAudioSource?.audioOffsetSeconds, next.clipBAudioSource.audioOffsetSeconds))
    );
}

function capturedCrossfadeChangesClips(captured: CapturedCrossfadeState): boolean {
    return (
        capturedCrossfadeChangesClipA(captured.previous, captured.next) ||
        capturedCrossfadeChangesClipB(captured.previous, captured.next)
    );
}

export const handleCrossfadeClips = createHandler<'crossfadeClips'>({
    canReportConflict: true,
    validate: (action, context) => findCrossfadeRefusal(action, context) === null,
    validationRefusalReason: findCrossfadeRefusal,
    compensationRefusalReason: findCrossfadeRefusal,
    execute: (alpha, context) => {
        const captured = capturedCrossfadeStates.get(alpha);
        if (captured !== undefined && !capturedCrossfadeMatchesLive(alpha, captured)) {
            return { status: 'conflict' };
        }
        const didWrite = crossfadeClips(alpha.payload.clipAId, alpha.payload.clipBId, alpha.payload.durationBeats);
        if (
            !didWrite &&
            (context?.replaysRecordedHistory === true ||
                (captured !== undefined && capturedCrossfadeChangesClips(captured)))
        ) {
            return { status: 'conflict' };
        }
        return toHandlerExecutionResult(didWrite);
    },
    describe: (action, context) => {
        const durationBeats = action.payload.durationBeats ?? DEFAULT_CROSSFADE_BEATS;
        const pair = findCrossfadePair(
            getTrackStoreState()?.tracks ?? [],
            action.payload.clipAId,
            action.payload.clipBId
        );
        if (!pair || pair.clipA.id === pair.clipB.id || !Number.isFinite(durationBeats) || durationBeats < 0) {
            capturedCrossfadeStates.delete(action);
            return { label: 'Crossfade clips', inverseAction: null };
        }
        const { clipA, clipB } = pair;
        if (priorActionInvalidatesCrossfade(clipA, clipB, context)) {
            capturedCrossfadeStates.delete(action);
            return { label: 'Crossfade clips', inverseAction: null };
        }
        const snapshots = computeCrossfadeSnapshots(clipA, clipB, durationBeats);
        if (!snapshots) {
            capturedCrossfadeStates.delete(action);
            return { label: 'Crossfade clips', inverseAction: null };
        }
        capturedCrossfadeStates.set(
            action,
            structuredClone({ durationBeats, previous: snapshots.previous, next: snapshots.next })
        );
        return {
            label: 'Crossfade clips',
            inverseAction: {
                type: 'restoreCrossfadeClips',
                payload: {
                    clipAId: clipA.id,
                    clipBId: clipB.id,
                    expected: snapshots.next,
                    replacement: snapshots.previous,
                },
            },
            redoAction: {
                type: 'restoreCrossfadeClips',
                payload: {
                    clipAId: clipA.id,
                    clipBId: clipB.id,
                    expected: snapshots.previous,
                    replacement: snapshots.next,
                },
            },
        };
    },
    validateSessionEntry: isCrossfadeClipsSessionEntry,
    undoable: true,
});
