import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { retrogradeMidiNotes } from '../../transformers/retrogradeMidiNotes';
import { retrogradeNotes } from '../../useCases/midiNoteTransforms/retrogradeNotes';
import { getWritableMidiClipReplayGuardForBatch } from '../getWritableMidiClipReplayGuard';

import { isMidiNoteTransformSessionEntry } from './isMidiNoteTransformSessionEntry';
import { prepareMidiNoteTransformUndo } from './prepareMidiNoteTransformUndo';

function prepareRetrogradeNotes(action: Extract<AppAction, { type: 'retrogradeNotes' }>) {
    return prepareMidiNoteTransformUndo({
        clipId: action.payload.clipId,
        label: 'Retrograde notes',
        transform: retrogradeMidiNotes,
    });
}

export const handleRetrogradeNotes = createHandler<'retrogradeNotes'>({
    execute: (action) => {
        if (!getWritableMidiClipReplayGuardForBatch(action.payload.clipId)) {
            return { status: 'conflict' };
        }
        const written = retrogradeNotes(action.payload.clipId);
        return { status: written ? 'written' : 'no-write' };
    },
    describe: (action) => prepareRetrogradeNotes(action).description,
    isNoop: (action) => prepareRetrogradeNotes(action).isNoop,
    validateSessionEntry: (entry) => {
        const { action } = entry;
        if (action.type !== 'retrogradeNotes') {
            return false;
        }
        return isMidiNoteTransformSessionEntry({
            entry,
            clipId: action.payload.clipId,
            transform: retrogradeMidiNotes,
        });
    },
    undoable: true,
});
