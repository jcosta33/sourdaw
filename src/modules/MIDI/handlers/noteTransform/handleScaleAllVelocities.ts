import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerNoopContext, type HandlerValidationContext } from '#/utils/handlerContract';

import { type MidiNote } from '../../models/MidiNote';
import { scaleMidiVelocities } from '../../transformers/scaleMidiVelocities';
import { scaleAllVelocities } from '../../useCases/midiNoteTransforms/scaleAllVelocities';
import { getWritableMidiClipReplayGuardForBatch } from '../getWritableMidiClipReplayGuard';

import { isMidiNoteTransformSessionEntry } from './isMidiNoteTransformSessionEntry';
import { prepareMidiNoteTransformUndo } from './prepareMidiNoteTransformUndo';

type ScaleAllVelocitiesAction = Extract<AppAction, { type: 'scaleAllVelocities' }>;

function transformScaleAllVelocities(action: ScaleAllVelocitiesAction, notes: readonly MidiNote[]): MidiNote[] {
    return scaleMidiVelocities({ notes, factor: action.payload.factor });
}

function findScaleAllVelocitiesNumericRefusal(action: ScaleAllVelocitiesAction): string | null {
    return Number.isFinite(action.payload.factor)
        ? null
        : `factor must be finite, got ${String(action.payload.factor)}`;
}

function findScaleAllVelocitiesRefusal(
    action: ScaleAllVelocitiesAction,
    context?: HandlerValidationContext
): string | null {
    const numericRefusal = findScaleAllVelocitiesNumericRefusal(action);
    if (numericRefusal !== null) {
        return numericRefusal;
    }
    return getWritableMidiClipReplayGuardForBatch(action.payload.clipId, context) === null
        ? `Clip "${action.payload.clipId}" is not a writable MIDI clip`
        : null;
}

function prepareScaleAllVelocities(
    action: ScaleAllVelocitiesAction,
    context?: HandlerValidationContext | HandlerNoopContext
) {
    const label = `Scale velocities ×${action.payload.factor}`;
    return prepareMidiNoteTransformUndo({
        context,
        clipId: action.payload.clipId,
        label,
        transform: (notes) => transformScaleAllVelocities(action, notes),
    });
}

export const handleScaleAllVelocities = createHandler<'scaleAllVelocities'>({
    execute: (action) => {
        if (
            findScaleAllVelocitiesNumericRefusal(action) !== null ||
            !getWritableMidiClipReplayGuardForBatch(action.payload.clipId)
        ) {
            return { status: 'conflict' };
        }
        const written = scaleAllVelocities(action.payload.clipId, action.payload.factor);
        return { status: written ? 'written' : 'no-write' };
    },
    validate: (action, context) => findScaleAllVelocitiesRefusal(action, context) === null,
    validationRefusalReason: findScaleAllVelocitiesRefusal,
    compensationRefusalReason: findScaleAllVelocitiesRefusal,
    describe: (action, context) => prepareScaleAllVelocities(action, context).description,
    isNoop: (action, context) => prepareScaleAllVelocities(action, context).isNoop,
    validateSessionEntry: (entry) => {
        const { action } = entry;
        if (action.type !== 'scaleAllVelocities') {
            return false;
        }
        return isMidiNoteTransformSessionEntry({
            entry,
            clipId: action.payload.clipId,
            transform: (notes) => transformScaleAllVelocities(action, notes),
        });
    },
    canReportConflict: true,
    undoable: true,
});
