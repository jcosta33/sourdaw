import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerNoopContext, type HandlerValidationContext } from '#/utils/handlerContract';

import { invertMidiNotes } from '../../transformers/invertMidiNotes';
import { invertNotes } from '../../useCases/midiNoteTransforms/invertNotes';
import { getWritableMidiClipReplayGuardForBatch } from '../getWritableMidiClipReplayGuard';

import { isMidiNoteTransformSessionEntry } from './isMidiNoteTransformSessionEntry';
import { prepareMidiNoteTransformUndo } from './prepareMidiNoteTransformUndo';

function findInvertNotesRefusal(
    action: Extract<AppAction, { type: 'invertNotes' }>,
    context?: HandlerValidationContext
): string | null {
    return getWritableMidiClipReplayGuardForBatch(action.payload.clipId, context) === null
        ? `Clip "${action.payload.clipId}" is not a writable MIDI clip`
        : null;
}

function prepareInvertNotes(
    action: Extract<AppAction, { type: 'invertNotes' }>,
    context?: HandlerValidationContext | HandlerNoopContext
) {
    return prepareMidiNoteTransformUndo({
        context,
        clipId: action.payload.clipId,
        label: 'Invert notes',
        transform: invertMidiNotes,
    });
}

export const handleInvertNotes = createHandler<'invertNotes'>({
    execute: (action) => {
        if (!getWritableMidiClipReplayGuardForBatch(action.payload.clipId)) {
            return { status: 'conflict' };
        }
        const written = invertNotes(action.payload.clipId);
        return { status: written ? 'written' : 'no-write' };
    },
    validate: (action, context) => findInvertNotesRefusal(action, context) === null,
    validationRefusalReason: findInvertNotesRefusal,
    compensationRefusalReason: findInvertNotesRefusal,
    describe: (action, context) => prepareInvertNotes(action, context).description,
    isNoop: (action, context) => prepareInvertNotes(action, context).isNoop,
    validateSessionEntry: (entry) => {
        const { action } = entry;
        if (action.type !== 'invertNotes') {
            return false;
        }
        return isMidiNoteTransformSessionEntry({
            entry,
            clipId: action.payload.clipId,
            transform: invertMidiNotes,
        });
    },
    canReportConflict: true,
    undoable: true,
});
