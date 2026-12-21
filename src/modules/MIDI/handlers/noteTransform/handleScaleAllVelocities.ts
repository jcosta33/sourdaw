import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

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

function prepareScaleAllVelocities(action: ScaleAllVelocitiesAction) {
    const label = `Scale velocities ×${action.payload.factor}`;
    return prepareMidiNoteTransformUndo({
        clipId: action.payload.clipId,
        label,
        transform: (notes) => transformScaleAllVelocities(action, notes),
    });
}

export const handleScaleAllVelocities = createHandler<'scaleAllVelocities'>({
    execute: (action) => {
        if (!getWritableMidiClipReplayGuardForBatch(action.payload.clipId)) {
            return { status: 'conflict' };
        }
        const written = scaleAllVelocities(action.payload.clipId, action.payload.factor);
        return { status: written ? 'written' : 'no-write' };
    },
    describe: (action) => prepareScaleAllVelocities(action).description,
    isNoop: (action) => prepareScaleAllVelocities(action).isNoop,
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
    undoable: true,
});
