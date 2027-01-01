import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerNoopContext, type HandlerValidationContext } from '#/utils/handlerContract';

import { retrogradeMidiNotes } from '../../transformers/retrogradeMidiNotes';
import { retrogradeNotes } from '../../useCases/midiNoteTransforms/retrogradeNotes';
import { getWritableMidiClipReplayGuardForBatch } from '../getWritableMidiClipReplayGuard';

import { isMidiNoteTransformSessionEntry } from './isMidiNoteTransformSessionEntry';
import { prepareMidiNoteTransformUndo } from './prepareMidiNoteTransformUndo';

function findRetrogradeNotesRefusal(
    action: Extract<AppAction, { type: 'retrogradeNotes' }>,
    context?: HandlerValidationContext
): string | null {
    return getWritableMidiClipReplayGuardForBatch(action.payload.clipId, context) === null
        ? `Clip "${action.payload.clipId}" is not a writable MIDI clip`
        : null;
}

function prepareRetrogradeNotes(
    action: Extract<AppAction, { type: 'retrogradeNotes' }>,
    context?: HandlerValidationContext | HandlerNoopContext
) {
    return prepareMidiNoteTransformUndo({
        context,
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
    validate: (action, context) => findRetrogradeNotesRefusal(action, context) === null,
    validationRefusalReason: findRetrogradeNotesRefusal,
    compensationRefusalReason: findRetrogradeNotesRefusal,
    describe: (action, context) => prepareRetrogradeNotes(action, context).description,
    isNoop: (action, context) => prepareRetrogradeNotes(action, context).isNoop,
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
    canReportConflict: true,
    undoable: true,
});
