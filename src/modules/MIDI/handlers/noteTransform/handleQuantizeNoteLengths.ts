import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerNoopContext, type HandlerValidationContext } from '#/utils/handlerContract';

import { type MidiNote } from '../../models/MidiNote';
import { quantizeMidiNoteLengths } from '../../transformers/quantizeMidiNoteLengths';
import { quantizeNoteLengths } from '../../useCases/midiNoteTransforms/quantizeNoteLengths';
import { getWritableMidiClipReplayGuardForBatch } from '../getWritableMidiClipReplayGuard';

import { isMidiNoteTransformSessionEntry } from './isMidiNoteTransformSessionEntry';
import { prepareMidiNoteTransformUndo } from './prepareMidiNoteTransformUndo';

type QuantizeNoteLengthsAction = Extract<AppAction, { type: 'quantizeNoteLengths' }>;

function transformQuantizeNoteLengths(action: QuantizeNoteLengthsAction, notes: readonly MidiNote[]): MidiNote[] {
    return quantizeMidiNoteLengths({
        notes,
        gridSize: action.payload.gridSize,
        noteIds: action.payload.noteIds,
    });
}

function findQuantizeNoteLengthsRefusal(
    action: QuantizeNoteLengthsAction,
    context?: HandlerValidationContext
): string | null {
    return getWritableMidiClipReplayGuardForBatch(action.payload.clipId, context) === null
        ? `Clip "${action.payload.clipId}" is not a writable MIDI clip`
        : null;
}

function prepareQuantizeNoteLengths(
    action: QuantizeNoteLengthsAction,
    context?: HandlerValidationContext | HandlerNoopContext
) {
    const label =
        action.payload.noteIds && action.payload.noteIds.length > 0
            ? 'Quantize selected note lengths'
            : 'Quantize note lengths';
    return prepareMidiNoteTransformUndo({
        context,
        clipId: action.payload.clipId,
        label,
        transform: (notes) => transformQuantizeNoteLengths(action, notes),
    });
}

export const handleQuantizeNoteLengths = createHandler<'quantizeNoteLengths'>({
    execute: (action) => {
        if (!getWritableMidiClipReplayGuardForBatch(action.payload.clipId)) {
            return { status: 'conflict' };
        }
        const written =
            action.payload.noteIds !== undefined
                ? quantizeNoteLengths(action.payload.clipId, action.payload.gridSize, action.payload.noteIds)
                : quantizeNoteLengths(action.payload.clipId, action.payload.gridSize);
        return { status: written ? 'written' : 'no-write' };
    },
    validate: (action, context) => findQuantizeNoteLengthsRefusal(action, context) === null,
    validationRefusalReason: findQuantizeNoteLengthsRefusal,
    compensationRefusalReason: findQuantizeNoteLengthsRefusal,
    describe: (action, context) => prepareQuantizeNoteLengths(action, context).description,
    isNoop: (action, context) => prepareQuantizeNoteLengths(action, context).isNoop,
    validateSessionEntry: (entry) => {
        const { action } = entry;
        if (action.type !== 'quantizeNoteLengths') {
            return false;
        }
        return isMidiNoteTransformSessionEntry({
            entry,
            clipId: action.payload.clipId,
            transform: (notes) => transformQuantizeNoteLengths(action, notes),
        });
    },
    canReportConflict: true,
    undoable: true,
});
