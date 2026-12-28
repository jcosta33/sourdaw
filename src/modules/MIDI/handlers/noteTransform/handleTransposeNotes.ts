import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerNoopContext, type HandlerValidationContext } from '#/utils/handlerContract';

import { type MidiNote } from '../../models/MidiNote';
import { transposeMidiNotes } from '../../transformers/transposeMidiNotes';
import { transposeNotes } from '../../useCases/midiNoteTransforms/transposeNotes';
import { getWritableMidiClipReplayGuardForBatch } from '../getWritableMidiClipReplayGuard';

import { isMidiNoteTransformSessionEntry } from './isMidiNoteTransformSessionEntry';
import { prepareMidiNoteTransformUndo } from './prepareMidiNoteTransformUndo';

type TransposeNotesAction = Extract<AppAction, { type: 'transposeNotes' }>;

function transformTransposeNotes(action: TransposeNotesAction, notes: readonly MidiNote[]): MidiNote[] {
    return transposeMidiNotes({
        notes,
        semitones: action.payload.semitones,
        noteIds: action.payload.noteIds,
    });
}

function findTransposeNotesNumericRefusal(action: TransposeNotesAction): string | null {
    return Number.isFinite(action.payload.semitones)
        ? null
        : `semitones must be finite, got ${String(action.payload.semitones)}`;
}

function findTransposeNotesRefusal(action: TransposeNotesAction, context?: HandlerValidationContext): string | null {
    const numericRefusal = findTransposeNotesNumericRefusal(action);
    if (numericRefusal !== null) {
        return numericRefusal;
    }
    return getWritableMidiClipReplayGuardForBatch(action.payload.clipId, context) === null
        ? `Clip "${action.payload.clipId}" is not a writable MIDI clip`
        : null;
}

function prepareTransposeNotes(action: TransposeNotesAction, context?: HandlerValidationContext | HandlerNoopContext) {
    const semitoneLabel = `${action.payload.semitones > 0 ? '+' : ''}${action.payload.semitones}`;
    const isSelected = (action.payload.noteIds?.length ?? 0) > 0;
    const label = isSelected
        ? `Transpose selected notes ${semitoneLabel} semitones`
        : `Transpose ${semitoneLabel} semitones`;
    return prepareMidiNoteTransformUndo({
        context,
        clipId: action.payload.clipId,
        label,
        transform: (notes) => transformTransposeNotes(action, notes),
    });
}

export const handleTransposeNotes = createHandler<'transposeNotes'>({
    execute: (action) => {
        if (
            findTransposeNotesNumericRefusal(action) !== null ||
            !getWritableMidiClipReplayGuardForBatch(action.payload.clipId)
        ) {
            return { status: 'conflict' };
        }
        const written =
            action.payload.noteIds !== undefined
                ? transposeNotes(action.payload.clipId, action.payload.semitones, action.payload.noteIds)
                : transposeNotes(action.payload.clipId, action.payload.semitones);
        return { status: written ? 'written' : 'no-write' };
    },
    validate: (action, context) => findTransposeNotesRefusal(action, context) === null,
    validationRefusalReason: findTransposeNotesRefusal,
    compensationRefusalReason: findTransposeNotesRefusal,
    describe: (action, context) => prepareTransposeNotes(action, context).description,
    isNoop: (action, context) => prepareTransposeNotes(action, context).isNoop,
    validateSessionEntry: (entry) => {
        const { action } = entry;
        if (action.type !== 'transposeNotes') {
            return false;
        }
        return isMidiNoteTransformSessionEntry({
            entry,
            clipId: action.payload.clipId,
            transform: (notes) => transformTransposeNotes(action, notes),
        });
    },
    canReportConflict: true,
    undoable: true,
});
