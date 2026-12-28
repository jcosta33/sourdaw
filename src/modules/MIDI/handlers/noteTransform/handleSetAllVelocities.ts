import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerNoopContext, type HandlerValidationContext } from '#/utils/handlerContract';

import { type MidiNote } from '../../models/MidiNote';
import { setMidiVelocities } from '../../transformers/setMidiVelocities';
import { setAllVelocities } from '../../useCases/midiNoteTransforms/setAllVelocities';
import { getWritableMidiClipReplayGuardForBatch } from '../getWritableMidiClipReplayGuard';

import { isMidiNoteTransformSessionEntry } from './isMidiNoteTransformSessionEntry';
import { prepareMidiNoteTransformUndo } from './prepareMidiNoteTransformUndo';

type SetAllVelocitiesAction = Extract<AppAction, { type: 'setAllVelocities' }>;

function transformSetAllVelocities(action: SetAllVelocitiesAction, notes: readonly MidiNote[]): MidiNote[] {
    return setMidiVelocities({ notes, velocity: action.payload.velocity });
}

function findSetAllVelocitiesNumericRefusal(action: SetAllVelocitiesAction): string | null {
    return Number.isFinite(action.payload.velocity)
        ? null
        : `velocity must be finite, got ${String(action.payload.velocity)}`;
}

function findSetAllVelocitiesRefusal(
    action: SetAllVelocitiesAction,
    context?: HandlerValidationContext
): string | null {
    const numericRefusal = findSetAllVelocitiesNumericRefusal(action);
    if (numericRefusal !== null) {
        return numericRefusal;
    }
    return getWritableMidiClipReplayGuardForBatch(action.payload.clipId, context) === null
        ? `Clip "${action.payload.clipId}" is not a writable MIDI clip`
        : null;
}

function prepareSetAllVelocities(
    action: SetAllVelocitiesAction,
    context?: HandlerValidationContext | HandlerNoopContext
) {
    const label = `Set all velocities to ${action.payload.velocity}`;
    return prepareMidiNoteTransformUndo({
        context,
        clipId: action.payload.clipId,
        label,
        transform: (notes) => transformSetAllVelocities(action, notes),
    });
}

export const handleSetAllVelocities = createHandler<'setAllVelocities'>({
    execute: (action) => {
        if (
            findSetAllVelocitiesNumericRefusal(action) !== null ||
            !getWritableMidiClipReplayGuardForBatch(action.payload.clipId)
        ) {
            return { status: 'conflict' };
        }
        const written = setAllVelocities(action.payload.clipId, action.payload.velocity);
        return { status: written ? 'written' : 'no-write' };
    },
    validate: (action, context) => findSetAllVelocitiesRefusal(action, context) === null,
    validationRefusalReason: findSetAllVelocitiesRefusal,
    compensationRefusalReason: findSetAllVelocitiesRefusal,
    describe: (action, context) => prepareSetAllVelocities(action, context).description,
    isNoop: (action, context) => prepareSetAllVelocities(action, context).isNoop,
    validateSessionEntry: (entry) => {
        const { action } = entry;
        if (action.type !== 'setAllVelocities') {
            return false;
        }
        return isMidiNoteTransformSessionEntry({
            entry,
            clipId: action.payload.clipId,
            transform: (notes) => transformSetAllVelocities(action, notes),
        });
    },
    canReportConflict: true,
    undoable: true,
});
