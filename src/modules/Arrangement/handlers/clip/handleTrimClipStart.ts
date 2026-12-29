import { createHandler } from '#/utils/createHandler';
import {
    type AppAction,
    type HandlerDescribeResult,
    type HandlerExecutionResult,
    type HandlerValidationContext,
} from '#/utils/handlerContract';

import { type Clip } from '../../models/Track';
import { takeLaneStore } from '../../stores/takeLaneStore';
import { audioClipStartTrimState } from '../../useCases/clipEditing/audioClipStartTrimState';
import { audioClipTrimOwner } from '../../useCases/clipEditing/audioClipTrimOwner';
import { audioClipTrimTakeSources } from '../../useCases/clipEditing/audioClipTrimTakeSources';
import { clipHasNotesBeforeOffset } from '../../useCases/clipEditing/clipHasNotesBeforeOffset';
import { planStartTrim } from '../../useCases/clipEditing/planStartTrim';
import { prepareAudioClipStartTrim } from '../../useCases/clipEditing/prepareAudioClipStartTrim';
import { prepareLegacyAudioClipStartTrim } from '../../useCases/clipEditing/prepareLegacyAudioClipStartTrim';
import { trimClipStart } from '../../useCases/clipEditing/trimClipStart';
import { trimmedStartBeat } from '../../useCases/clipEditing/trimmedStartBeat';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { admitsBatchClipEdit } from './admitsBatchClipEdit';
import { createMidiRowCoordinateReplay } from './midiRowCoordinateReplay';
import { readPlannedClip } from './readPlannedClip';

const rowReplay = createMidiRowCoordinateReplay('trimClipStart');

type TrimClipStartAction = Extract<AppAction, { type: 'trimClipStart' }>;
type ResolvedMidiTrimPlan = {
    clip: Clip;
    anchor: number | null | undefined;
    plannedClip: Clip | undefined;
};

type AudioTrimCapture = Extract<AppAction, { type: 'restoreAudioClipStartTrim' }>['payload'];
const preparedAudioTrims = new WeakMap<object, AudioTrimCapture>();
type LegacyTrim = {
    before: Clip;
    after: Clip;
    clock: ReturnType<typeof audioClipStartTrimState.captureClock>;
    isCurrent: () => boolean;
};
const preparedLegacyRedos = new WeakMap<object, LegacyTrim | null>();

function isHistoricTrimRedo(
    action: Extract<AppAction, { type: 'trimClipStart' }>,
    inverse: AppAction | null | undefined
): boolean {
    return (
        inverse?.type === 'trimClipStart' &&
        inverse.payload.clipId === action.payload.clipId &&
        !Object.hasOwn(inverse.payload, 'midiOffsetBeats')
    );
}

function executeLegacyTrim(alpha: TrimClipStartAction, legacy: LegacyTrim | null | undefined): HandlerExecutionResult {
    if (!legacy || !legacy.isCurrent() || !audioClipTrimOwner.matches(legacy.before, legacy.clock)) {
        return { status: 'conflict' };
    }
    const proof = audioClipTrimOwner.captureCommitValidation(legacy.before, legacy.after, legacy.clock);
    if (!proof) {
        return { status: 'conflict' };
    }
    if (!trimClipStart(alpha.payload.clipId, alpha.payload.newStartBeat, legacy.after.loopOriginBeat ?? null)) {
        proof.release();
        return { status: 'conflict' };
    }
    return {
        status: 'written',
        commitValidation: {
            ...proof,
            beforeCommit: () => {
                if (!legacy.isCurrent()) {
                    return 'Historic trim Redo entry changed';
                }
                return proof.beforeCommit();
            },
        },
    };
}

function executeCapturedAudioTrim(alpha: TrimClipStartAction, audio: AudioTrimCapture): HandlerExecutionResult {
    // The same live owner and clock that supplied the description must
    // still authorize the write; unrelated clip facets remain live.
    const capture = audioClipStartTrimState.decodePayload(audio);
    if (!capture || !audioClipTrimOwner.matches(capture.before, audio.clock, capture.takeSourceTransitions)) {
        return { status: 'conflict' };
    }
    const proof = audioClipTrimOwner.captureCommitValidation(
        capture.before,
        capture.after,
        audio.clock,
        capture.takeSourceTransitions
    );
    if (!proof) {
        return { status: 'conflict' };
    }
    const lanes = audioClipTrimTakeSources.project(
        takeLaneStore.value?.lanes ?? [],
        capture.clipId,
        capture.takeSourceTransitions,
        'apply'
    );
    if (!lanes) {
        proof.release();
        return { status: 'conflict' };
    }
    if (capture.takeSourceTransitions.length > 0) {
        takeLaneStore.set({ lanes });
    }
    const written = trimClipStart(alpha.payload.clipId, alpha.payload.newStartBeat);
    if (!written) {
        proof.release();
        return { status: 'conflict' };
    }
    return { status: 'written', commitValidation: proof };
}

/** A recorded pre-anchor leftward trim that the fresh left-reveal mint would otherwise capture. */
function isLegacyLeftwardAnchorlessTrim(alpha: TrimClipStartAction, clip: Clip): boolean {
    return (
        clip.type === 'midi' &&
        clip.loopEnabled === true &&
        clip.loopOriginBeat === undefined &&
        alpha.payload.newStartBeat < clip.startBeat
    );
}

/** The anchor the trim writes: the exact one a recorded leg carries, else the request's own. */
function writtenAnchor(
    alpha: TrimClipStartAction,
    context: HandlerValidationContext | undefined
): number | null | undefined {
    const { payload } = alpha;
    const anchor = payload.appliedLoopOriginBeat === undefined ? payload.loopOriginBeat : payload.appliedLoopOriginBeat;
    const recorded = context?.replaysRecordedHistory === true || context?.recordedRedo !== undefined;
    if (anchor !== undefined || !recorded) {
        return anchor;
    }
    let clip: Clip | undefined;
    try {
        clip = getTrackStoreState()
            ?.tracks.flatMap((track) => track.clips)
            .find((candidate) => candidate.id === payload.clipId);
    } catch {
        return anchor;
    }
    if (!clip || !isLegacyLeftwardAnchorlessTrim(alpha, clip)) {
        return anchor;
    }
    // Redo does not pass through the undo seam's legacy-anchor normalization:
    // keep an old leftward replay on the pre-change anchorless law instead of
    // the fresh left-reveal mint (#8996).
    return null;
}

function executeFreshTrim(
    alpha: TrimClipStartAction,
    context: HandlerValidationContext | undefined
): HandlerExecutionResult {
    let capturesMidi =
        Object.hasOwn(alpha.payload, 'audioOffsetBeats') ||
        Object.hasOwn(alpha.payload, 'midiOffsetBeats') ||
        alpha.payload.midiRowCoordinates !== undefined;
    if (!capturesMidi) {
        try {
            const clip = getTrackStoreState()
                ?.tracks.flatMap((track) => track.clips)
                .find((candidate) => candidate.id === alpha.payload.clipId);
            capturesMidi = clip?.type === 'midi';
        } catch {
            return { status: 'no-write' };
        }
    }
    if (!capturesMidi) {
        return toHandlerExecutionResult(
            trimClipStart(
                alpha.payload.clipId,
                alpha.payload.newStartBeat,
                writtenAnchor(alpha, context),
                alpha.payload.audioOffsetBeats,
                alpha.payload.midiOffsetBeats
            )
        );
    }
    const coordinates: NonNullable<Parameters<typeof trimClipStart>[5]> = {
        restore: alpha.payload.midiRowCoordinates,
    };
    const didWrite = trimClipStart(
        alpha.payload.clipId,
        alpha.payload.newStartBeat,
        writtenAnchor(alpha, context),
        alpha.payload.audioOffsetBeats,
        alpha.payload.midiOffsetBeats,
        coordinates
    );
    if (!didWrite) {
        if (coordinates.refused || alpha.payload.midiRowCoordinates !== undefined) {
            return { status: 'conflict' };
        }
        return { status: 'no-write' };
    }
    if (coordinates.capture) {
        rowReplay.recordApplied(alpha, coordinates.capture);
    }
    return { status: 'written' };
}

function resolveMidiTrimPlan(
    alpha: TrimClipStartAction,
    clip: Clip,
    context: HandlerValidationContext | undefined
): ResolvedMidiTrimPlan {
    const anchor = writtenAnchor(alpha, context);
    const plan = planStartTrim(clip, alpha.payload.newStartBeat, {
        anchorBeat: anchor,
        audioOffsetBeats: alpha.payload.audioOffsetBeats,
        midiOffsetBeats: alpha.payload.midiOffsetBeats,
        hasNotesBeforeOffset: clipHasNotesBeforeOffset(clip, Math.max(0, alpha.payload.newStartBeat)),
    });
    if (plan === null || plan === 'refused') {
        return { clip, anchor, plannedClip: undefined };
    }
    return { clip, anchor, plannedClip: plan.clip };
}

function applyMidiTrimOffsetExpectations(
    plan: ResolvedMidiTrimPlan,
    inverseAction: TrimClipStartAction,
    redoAction: TrimClipStartAction
): void {
    const { clip, plannedClip } = plan;
    const priorMidiOffsetBeats = clip.midiOffsetBeats ?? 0;
    inverseAction.payload.audioOffsetBeats = clip.audioOffsetBeats ?? null;
    inverseAction.payload.midiOffsetBeats = clip.midiOffsetBeats ?? null;
    inverseAction.payload.expectedMidiOffsetBeats = priorMidiOffsetBeats;
    redoAction.payload.expectedMidiOffsetBeats = priorMidiOffsetBeats;
    if (plannedClip) {
        inverseAction.payload.expectedStartBeat = plannedClip.startBeat;
        inverseAction.payload.expectedMidiOffsetBeats = plannedClip.midiOffsetBeats ?? 0;
    }
}

function applyMidiTrimLoopExpectations(
    plan: ResolvedMidiTrimPlan,
    inverseAction: TrimClipStartAction,
    redoAction: TrimClipStartAction
): void {
    const { clip, anchor, plannedClip } = plan;
    const priorLoopOriginBeat = clip.loopOriginBeat ?? null;
    let anchorAfter: number | null = null;
    if (anchor !== null) {
        anchorAfter = priorLoopOriginBeat;
        if (plannedClip) {
            anchorAfter = plannedClip.loopOriginBeat ?? null;
        }
    }
    inverseAction.payload.expectedLoopOriginBeat = anchorAfter;
    redoAction.payload.expectedLoopOriginBeat = priorLoopOriginBeat;
    redoAction.payload.appliedLoopOriginBeat = anchorAfter;
}

/** The scalar inverse and redo of a trim of the planned clip: each leg expects the state the other leaves. */
function describeScalarTrim(
    alpha: TrimClipStartAction,
    clip: Clip,
    label: string,
    context: HandlerValidationContext | undefined
): HandlerDescribeResult {
    const inversePayload: {
        clipId: string;
        newStartBeat: number;
        loopOriginBeat: number | null;
        audioOffsetBeats?: number | null;
        midiOffsetBeats?: number | null;
        expectedStartBeat: number;
        expectedMidiOffsetBeats?: number;
        expectedLoopOriginBeat?: number | null;
    } = {
        clipId: clip.id,
        // The inverse records the pre-action anchor exactly (#5198): a
        // value puts it back, `null` records a clip that carried none —
        // so the undo of a leftward extension replays rightward and
        // stays anchorless instead of minting at the extension start.
        // Entries recorded before the field existed decode without it
        // and replay the mint law they always did.
        loopOriginBeat: clip.loopOriginBeat ?? null,
        newStartBeat: clip.startBeat,
        // The writer moves the head only to a start before the clip's end, clamped at beat 0.
        expectedStartBeat: trimmedStartBeat(clip, alpha.payload.newStartBeat),
    };
    const inverseAction = { type: 'trimClipStart' as const, payload: inversePayload };
    const redoAction = {
        type: 'trimClipStart' as const,
        payload: { ...structuredClone(alpha.payload), expectedStartBeat: clip.startBeat },
    };
    if (clip.type !== 'midi') {
        return { label, inverseAction, redoAction };
    }
    const plan = resolveMidiTrimPlan(alpha, clip, context);
    applyMidiTrimOffsetExpectations(plan, inverseAction, redoAction);
    applyMidiTrimLoopExpectations(plan, inverseAction, redoAction);
    return { label, ...rowReplay.describe(alpha, inverseAction, redoAction) };
}

/** The captured audio trim: both legs restore the whole clip and the take sources the trim moves. */
function describeAudioTrim(alpha: TrimClipStartAction, clip: Clip, label: string): HandlerDescribeResult {
    const before = structuredClone(clip);
    const clock = audioClipStartTrimState.captureClock();
    const after = prepareAudioClipStartTrim(
        before,
        alpha.payload.newStartBeat,
        audioClipStartTrimState.timeline(clock)
    );
    if (!after) {
        return { label, inverseAction: null };
    }
    const takeSourceTransitions = audioClipTrimTakeSources.capture(
        before,
        takeLaneStore.value?.lanes ?? [],
        audioClipStartTrimState.timeline(clock)
    );
    const capture: AudioTrimCapture = {
        clipId: clip.id,
        before,
        after,
        clock,
        takeSourceTransitions,
        direction: 'restore',
    };
    preparedAudioTrims.set(alpha, capture);
    return {
        label,
        inverseAction: { type: 'restoreAudioClipStartTrim', payload: capture },
        redoAction: { type: 'restoreAudioClipStartTrim', payload: { ...capture, direction: 'apply' } },
    };
}

function hasExpectation(payload: TrimClipStartAction['payload']): boolean {
    return (
        payload.expectedStartBeat !== undefined ||
        payload.expectedMidiOffsetBeats !== undefined ||
        payload.expectedLoopOriginBeat !== undefined
    );
}

/** Whether the clip is where a recorded leg expects it: the head, and for MIDI the stored offset and loop anchor. */
function holdsExpectedState(payload: TrimClipStartAction['payload'], clip: Clip | undefined): boolean {
    if (payload.expectedStartBeat !== undefined && clip?.startBeat !== payload.expectedStartBeat) {
        return false;
    }
    if (
        payload.expectedMidiOffsetBeats !== undefined &&
        (clip?.midiOffsetBeats ?? 0) !== payload.expectedMidiOffsetBeats
    ) {
        return false;
    }
    return (
        payload.expectedLoopOriginBeat === undefined ||
        (clip?.loopOriginBeat ?? null) === payload.expectedLoopOriginBeat
    );
}

function isHistoricAudioRedo(
    clip: Clip,
    historicRedo: boolean,
    replay: HandlerValidationContext['recordedRedo']
): replay is NonNullable<HandlerValidationContext['recordedRedo']> {
    return historicRedo && clip.type === 'audio' && replay !== undefined;
}

function usesAudioTrimCapture(alpha: TrimClipStartAction, clip: Clip, historicRedo: boolean): boolean {
    return (
        clip.type === 'audio' &&
        !historicRedo &&
        !Object.hasOwn(alpha.payload, 'loopOriginBeat') &&
        !Object.hasOwn(alpha.payload, 'audioOffsetBeats') &&
        !Object.hasOwn(alpha.payload, 'midiOffsetBeats')
    );
}

export const handleTrimClipStart = createHandler<'trimClipStart'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (alpha) => hasExpectation(alpha.payload),
    validate: (alpha, context) =>
        admitsBatchClipEdit(alpha, hasExpectation(alpha.payload), context) &&
        (!hasExpectation(alpha.payload) ||
            holdsExpectedState(alpha.payload, readPlannedClip(alpha.payload.clipId, context))),
    validateSessionEntry: (entry) =>
        audioClipStartTrimState.isSessionEntry(entry) && rowReplay.validateSessionEntry(entry),
    execute: (alpha, context) => {
        if (
            hasExpectation(alpha.payload) &&
            !holdsExpectedState(alpha.payload, readPlannedClip(alpha.payload.clipId))
        ) {
            return { status: 'conflict' };
        }
        if (!rowReplay.canExecute(alpha)) {
            return { status: 'conflict' };
        }
        if (preparedLegacyRedos.has(alpha)) {
            return executeLegacyTrim(alpha, preparedLegacyRedos.get(alpha));
        }
        const audio = preparedAudioTrims.get(alpha);
        if (audio) {
            return executeCapturedAudioTrim(alpha, audio);
        }
        return executeFreshTrim(alpha, context);
    },
    describe: (alpha, context?: HandlerValidationContext) => {
        const label = 'Trim clip start';
        preparedAudioTrims.delete(alpha);
        preparedLegacyRedos.delete(alpha);
        const replay = context?.recordedRedo;
        const historicRedo = isHistoricTrimRedo(alpha, replay?.inverseAction);
        if (historicRedo) {
            // Mark refusal too: a retired entry or missing owner must never fall
            // through to the indistinguishable fresh forward action.
            preparedLegacyRedos.set(alpha, null);
        }
        try {
            const clip = readPlannedClip(alpha.payload.clipId, context);
            if (!clip) {
                return { label, inverseAction: null };
            }

            if (isHistoricAudioRedo(clip, historicRedo, replay)) {
                const before = structuredClone(clip);
                const after = prepareLegacyAudioClipStartTrim(
                    before,
                    alpha.payload.newStartBeat,
                    alpha.payload.loopOriginBeat
                );
                if (!replay.isCurrent() || !after) {
                    return { label, inverseAction: null };
                }
                preparedLegacyRedos.set(alpha, {
                    before,
                    after,
                    clock: audioClipStartTrimState.captureClock(),
                    isCurrent: replay.isCurrent,
                });
            } else {
                // MIDI history keeps its original offset/row restoration route.
                preparedLegacyRedos.delete(alpha);
            }

            if (usesAudioTrimCapture(alpha, clip, historicRedo)) {
                return describeAudioTrim(alpha, clip, label);
            }

            return describeScalarTrim(alpha, clip, label, context);
        } catch {
            return { label, inverseAction: null };
        }
    },
    prepareAbort: rowReplay.prepareAbort,
    undoable: true,
});
