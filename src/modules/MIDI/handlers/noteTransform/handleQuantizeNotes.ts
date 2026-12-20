import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { type MidiNote } from '../../models/MidiNote';
import { quantizeMidiNotes } from '../../transformers/quantizeMidiNotes';
import { quantizeNotes } from '../../useCases/midiNoteTransforms/quantizeNotes';
import { getWritableMidiClipReplayGuardForBatch } from '../getWritableMidiClipReplayGuard';

import { isMidiNoteTransformSessionEntry } from './isMidiNoteTransformSessionEntry';
import { prepareMidiNoteTransformUndo } from './prepareMidiNoteTransformUndo';

type QuantizeNotesAction = Extract<AppAction, { type: 'quantizeNotes' }>;

function transformQuantizeNotes(action: QuantizeNotesAction, notes: readonly MidiNote[]): MidiNote[] {
    return quantizeMidiNotes({
        notes,
        gridSize: action.payload.gridSize,
        strength: action.payload.strength,
        swing: action.payload.swing,
        noteIds: action.payload.noteIds,
    });
}

function prepareQuantizeNotes(action: QuantizeNotesAction) {
    const label =
        action.payload.noteIds && action.payload.noteIds.length > 0 ? 'Quantize selected notes' : 'Quantize notes';
    return prepareMidiNoteTransformUndo({
        clipId: action.payload.clipId,
        label,
        transform: (notes) => transformQuantizeNotes(action, notes),
    });
}

export const handleQuantizeNotes = createHandler<'quantizeNotes'>({
    execute: (action) => {
        if (!getWritableMidiClipReplayGuardForBatch(action.payload.clipId)) {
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
    describe: (action) => prepareQuantizeNotes(action).description,
    isNoop: (action) => prepareQuantizeNotes(action).isNoop,
    validateSessionEntry: (entry) => {
        const { action } = entry;
        if (action.type !== 'quantizeNotes') {
            return false;
        }
        return isMidiNoteTransformSessionEntry({
            entry,
            clipId: action.payload.clipId,
            transform: (notes) => transformQuantizeNotes(action, notes),
        });
    },
    undoable: true,
});
