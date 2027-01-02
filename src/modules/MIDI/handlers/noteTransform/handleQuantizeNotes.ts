import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerNoopContext, type HandlerValidationContext } from '#/utils/handlerContract';

import { type MidiNote } from '../../models/MidiNote';
import { quantizeMidiNotes } from '../../transformers/quantizeMidiNotes';
import { quantizeNotes } from '../../useCases/midiNoteTransforms/quantizeNotes';
import { resolveMidiClipSongGridOriginForBatch } from '../../useCases/midiNoteTransforms/resolveMidiClipSongGridOrigin';
import { getWritableMidiClipReplayGuardForBatch } from '../getWritableMidiClipReplayGuard';

import { isMidiNoteTransformSessionEntry } from './isMidiNoteTransformSessionEntry';
import { prepareMidiNoteTransformUndo } from './prepareMidiNoteTransformUndo';

type QuantizeNotesAction = Extract<AppAction, { type: 'quantizeNotes' }>;

function transformQuantizeNotes(
    action: QuantizeNotesAction,
    notes: readonly MidiNote[],
    gridOriginBeat: number
): MidiNote[] {
    return quantizeMidiNotes({
        notes,
        gridSize: action.payload.gridSize,
        strength: action.payload.strength,
        swing: action.payload.swing,
        noteIds: action.payload.noteIds,
        gridOriginBeat,
    });
}

function findQuantizeNotesNumericRefusal(action: QuantizeNotesAction): string | null {
    const { gridSize, strength, swing } = action.payload;
    if (!Number.isFinite(gridSize) || gridSize <= 0) {
        return `gridSize must be a positive finite number, got ${String(gridSize)}`;
    }
    if (strength !== undefined && !Number.isFinite(strength)) {
        return `strength must be finite, got ${String(strength)}`;
    }
    if (swing !== undefined && !Number.isFinite(swing)) {
        return `swing must be finite, got ${String(swing)}`;
    }
    return null;
}

function findQuantizeNotesRefusal(action: QuantizeNotesAction, context?: HandlerValidationContext): string | null {
    const numericRefusal = findQuantizeNotesNumericRefusal(action);
    if (numericRefusal !== null) {
        return numericRefusal;
    }
    return getWritableMidiClipReplayGuardForBatch(action.payload.clipId, context) === null
        ? `Clip "${action.payload.clipId}" is not a writable MIDI clip`
        : null;
}

function prepareQuantizeNotes(action: QuantizeNotesAction, context?: HandlerValidationContext | HandlerNoopContext) {
    const label =
        action.payload.noteIds && action.payload.noteIds.length > 0 ? 'Quantize selected notes' : 'Quantize notes';
    const gridOriginBeat = resolveMidiClipSongGridOriginForBatch(action.payload.clipId, context);
    return prepareMidiNoteTransformUndo({
        context,
        clipId: action.payload.clipId,
        label,
        transform: (notes) => transformQuantizeNotes(action, notes, gridOriginBeat),
        expectedGridOriginBeat: gridOriginBeat,
    });
}

export const handleQuantizeNotes = createHandler<'quantizeNotes'>({
    execute: (action) => {
        if (
            findQuantizeNotesNumericRefusal(action) !== null ||
            !getWritableMidiClipReplayGuardForBatch(action.payload.clipId)
        ) {
            return { status: 'conflict' };
        }
        const written =
            action.payload.noteIds !== undefined
                ? quantizeNotes(
                      action.payload.clipId,
                      action.payload.gridSize,
                      action.payload.strength,
                      action.payload.swing,
                      action.payload.noteIds
                  )
                : quantizeNotes(
                      action.payload.clipId,
                      action.payload.gridSize,
                      action.payload.strength,
                      action.payload.swing
                  );
        return { status: written ? 'written' : 'no-write' };
    },
    validate: (action, context) => findQuantizeNotesRefusal(action, context) === null,
    validationRefusalReason: findQuantizeNotesRefusal,
    compensationRefusalReason: findQuantizeNotesRefusal,
    describe: (action, context) => prepareQuantizeNotes(action, context).description,
    isNoop: (action, context) => prepareQuantizeNotes(action, context).isNoop,
    validateSessionEntry: (entry) => {
        const { action } = entry;
        if (action.type !== 'quantizeNotes') {
            return false;
        }
        const gridOriginBeat =
            entry.inverseAction?.type === 'restoreMidiClipNotes'
                ? (entry.inverseAction.payload.noteTransformReplayGuard?.expectedGridOriginBeat ?? 0)
                : 0;
        return isMidiNoteTransformSessionEntry({
            entry,
            clipId: action.payload.clipId,
            transform: (notes) => transformQuantizeNotes(action, notes, gridOriginBeat),
        });
    },
    canReportConflict: true,
    undoable: true,
});
