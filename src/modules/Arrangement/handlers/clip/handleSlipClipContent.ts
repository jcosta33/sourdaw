import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { type Clip } from '../../models/Track';
import { takeLaneStore } from '../../stores/takeLaneStore';
import { audioClipSlipOwner } from '../../useCases/clipEditing/audioClipSlipOwner';
import { audioClipSlipState, type AudioClipSlipCapture } from '../../useCases/clipEditing/audioClipSlipState';
import { audioClipStartTrimState } from '../../useCases/clipEditing/audioClipStartTrimState';
import { planMidiSlip } from '../../useCases/clipEditing/planMidiSlip';
import { prepareAudioClipSlip } from '../../useCases/clipEditing/prepareAudioClipSlip';
import { slipClipContent } from '../../useCases/clipEditing/slipClipContent';

import { admitsBatchClipEdit } from './admitsBatchClipEdit';
import { createMidiRowCoordinateReplay } from './midiRowCoordinateReplay';
import { readPlannedClip } from './readPlannedClip';

const rowReplay = createMidiRowCoordinateReplay('slipClipContent');

type SlipAction = Extract<AppAction, { type: 'slipClipContent' }>;
const preparedAudioSlips = new WeakMap<object, AudioClipSlipCapture>();

function captureAudioSlip(action: SlipAction, clip: Clip | undefined): AudioClipSlipCapture | null {
    if (
        action.payload.clipType !== 'audio' ||
        Object.hasOwn(action.payload, 'rowLiftBeats') ||
        Object.hasOwn(action.payload, 'loopOriginBeat')
    ) {
        return null;
    }
    if (!clip) {
        return null;
    }
    const before = structuredClone({
        clip,
        lanes: takeLaneStore.value?.lanes.filter((lane) => lane.trackId === clip.trackId) ?? [],
    });
    const clock = audioClipStartTrimState.captureClock();
    const after = prepareAudioClipSlip(before, action.payload.offset, audioClipStartTrimState.timeline(clock));
    if (!after) {
        return null;
    }
    return { clipId: clip.id, offset: action.payload.offset, before, after, clock, direction: 'restore' };
}

function storedOffset(clipId: string, context?: HandlerValidationContext): number | undefined {
    const clip = readPlannedClip(clipId, context);
    if (!clip) {
        return undefined;
    }
    return clip.midiOffsetBeats ?? 0;
}

function normalizeStoredLoopOriginBeat(value: number | undefined): number | null {
    return value !== undefined && Number.isFinite(value) ? value : null;
}

function hasForgedMidiAnchor(action: SlipAction): boolean {
    return (
        action.payload.clipType === 'midi' &&
        Object.hasOwn(action.payload, 'loopOriginBeat') &&
        !Object.hasOwn(action.payload, 'rowLiftBeats')
    );
}

function storedLoopOriginBeat(clipId: string, context?: HandlerValidationContext): number | null | undefined {
    const clip = readPlannedClip(clipId, context);
    if (!clip) {
        return undefined;
    }
    return normalizeStoredLoopOriginBeat(clip.loopOriginBeat);
}

function redoMatchesPairedInverse(action: SlipAction, context?: HandlerValidationContext): boolean {
    const pair = rowReplay.getPair(action);
    if (!pair || pair.redoAction !== action || action.payload.clipType !== 'midi') {
        return true;
    }
    if (pair.inverseAction.type !== 'slipClipContent') {
        return false;
    }
    const clip = readPlannedClip(action.payload.clipId, context);
    if (!clip) {
        return false;
    }
    const plan = planMidiSlip(clip, action.payload.offset, {
        rowLiftBeats: action.payload.rowLiftBeats,
        loopOriginBeat: action.payload.loopOriginBeat,
    });
    if (plan === 'refused') {
        return false;
    }
    const expectedOffset = pair.inverseAction.payload.expectedOffset;
    const expectedAnchor = pair.inverseAction.payload.expectedLoopOriginBeat;
    const offsetOk = expectedOffset === undefined || (plan.clip.midiOffsetBeats ?? 0) === expectedOffset;
    const anchorOk =
        expectedAnchor === undefined || normalizeStoredLoopOriginBeat(plan.clip.loopOriginBeat) === expectedAnchor;
    return offsetOk && anchorOk;
}

function slipGuardsHold(action: SlipAction, context?: HandlerValidationContext): boolean {
    const offsetMatches =
        action.payload.expectedOffset === undefined ||
        storedOffset(action.payload.clipId, context) === action.payload.expectedOffset;
    const anchorMatches =
        action.payload.expectedLoopOriginBeat === undefined ||
        storedLoopOriginBeat(action.payload.clipId, context) === action.payload.expectedLoopOriginBeat;
    return offsetMatches && anchorMatches;
}

function shouldReportMidiSlipConflict(
    coordinates: NonNullable<Parameters<typeof slipClipContent>[4]>,
    action: SlipAction,
    context?: HandlerValidationContext
): boolean {
    return (
        coordinates.refused === true ||
        action.payload.midiRowCoordinates !== undefined ||
        action.payload.expectedOffset !== undefined ||
        action.payload.expectedLoopOriginBeat !== undefined ||
        context?.replaysRecordedHistory === true
    );
}

function isUnguardedSlipReplay(action: SlipAction, context?: HandlerValidationContext): boolean {
    // Declaring `canReportConflict: true` admits `slipClipContent` as an undo
    // step-over target (#2881). Modern audio slips emit `restoreAudioClipSlip`
    // for replay and `storedOffset` only reads `midiOffsetBeats`, so legacy
    // audio slip inverses and unguarded legacy MIDI inverses written before
    // `expectedOffset` existed cannot prove live state still matches and must
    // be refused instead of overwriting it.
    return (
        context?.replaysRecordedHistory === true &&
        (action.payload.clipType === 'audio' || action.payload.expectedOffset === undefined)
    );
}

function canExecute(action: SlipAction, context?: HandlerValidationContext): boolean {
    if (isUnguardedSlipReplay(action, context) || hasForgedMidiAnchor(action)) {
        return false;
    }
    return slipGuardsHold(action) && rowReplay.canExecute(action) && redoMatchesPairedInverse(action);
}

export const handleSlipClipContent = createHandler<'slipClipContent'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => action.payload.expectedOffset !== undefined,
    validate: (action, context) =>
        !isUnguardedSlipReplay(action, context) &&
        !hasForgedMidiAnchor(action) &&
        admitsBatchClipEdit(action, action.payload.expectedOffset !== undefined, context) &&
        slipGuardsHold(action, context) &&
        redoMatchesPairedInverse(action, context),
    validateSessionEntry: (entry) => audioClipSlipState.isSessionEntry(entry) && rowReplay.validateSessionEntry(entry),
    execute: (action, context) => {
        if (!canExecute(action, context)) {
            return { status: 'conflict' };
        }
        if (action.payload.clipType === 'audio') {
            const capture =
                preparedAudioSlips.get(action) ?? captureAudioSlip(action, readPlannedClip(action.payload.clipId));
            if (!capture || !audioClipSlipOwner.matches(capture.before, capture.clock)) {
                return { status: 'conflict' };
            }
            const proof = audioClipSlipOwner.captureCommitValidation(capture.before, capture.after, capture.clock);
            if (!proof) {
                return { status: 'conflict' };
            }
            if (!audioClipSlipOwner.write(capture.before, capture.after)) {
                proof.release();
                return { status: 'conflict' };
            }
            return { status: 'written', commitValidation: proof };
        }
        const coordinates: NonNullable<Parameters<typeof slipClipContent>[4]> = {
            restore: action.payload.midiRowCoordinates,
        };
        const didWrite = slipClipContent(
            action.payload.clipId,
            action.payload.clipType,
            action.payload.offset,
            action.payload.rowLiftBeats,
            coordinates,
            action.payload.loopOriginBeat
        );
        if (!didWrite) {
            return { status: shouldReportMidiSlipConflict(coordinates, action, context) ? 'conflict' : 'no-write' };
        }
        if (coordinates.capture) {
            rowReplay.recordApplied(action, coordinates.capture);
        }
        return { status: 'written' };
    },
    describe: (action, context) => {
        const label = 'Slip clip content';
        try {
            const clip = readPlannedClip(action.payload.clipId, context);
            if (action.payload.clipType === 'audio') {
                const capture = captureAudioSlip(action, clip);
                if (!capture) {
                    return { label, inverseAction: null };
                }
                preparedAudioSlips.set(action, capture);
                return {
                    label,
                    inverseAction: { type: 'restoreAudioClipSlip', payload: capture },
                    redoAction: { type: 'restoreAudioClipSlip', payload: { ...capture, direction: 'apply' } },
                };
            }
            if (!clip || hasForgedMidiAnchor(action)) {
                return { label, inverseAction: null };
            }
            const plan = planMidiSlip(clip, action.payload.offset, {
                rowLiftBeats: action.payload.rowLiftBeats,
                loopOriginBeat: action.payload.loopOriginBeat,
            });
            if (plan === 'refused') {
                return { label, inverseAction: null };
            }
            const previousOffset = clip.midiOffsetBeats ?? 0;
            const previousLoopOriginBeat = normalizeStoredLoopOriginBeat(clip.loopOriginBeat);
            const inversePayload: SlipAction['payload'] = {
                clipId: clip.id,
                clipType: action.payload.clipType,
                offset: previousOffset,
                rowLiftBeats: plan.rowShiftBeats === 0 ? 0 : -plan.rowShiftBeats,
                expectedOffset: plan.clip.midiOffsetBeats ?? 0,
                loopOriginBeat: previousLoopOriginBeat,
                expectedLoopOriginBeat: normalizeStoredLoopOriginBeat(plan.clip.loopOriginBeat),
            };
            const inverseAction = { type: 'slipClipContent' as const, payload: inversePayload };
            const redoAction = {
                type: 'slipClipContent' as const,
                payload: {
                    ...structuredClone(action.payload),
                    expectedOffset: previousOffset,
                    expectedLoopOriginBeat: previousLoopOriginBeat,
                },
            };
            return { label, ...rowReplay.describe(action, inverseAction, redoAction) };
        } catch {
            return { label, inverseAction: null };
        }
    },
    prepareAbort: rowReplay.prepareAbort,
    undoable: true,
});
