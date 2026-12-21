import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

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

function prepareSetAllVelocities(action: SetAllVelocitiesAction) {
    const label = `Set all velocities to ${action.payload.velocity}`;
    return prepareMidiNoteTransformUndo({
        clipId: action.payload.clipId,
        label,
        transform: (notes) => transformSetAllVelocities(action, notes),
    });
}

export const handleSetAllVelocities = createHandler<'setAllVelocities'>({
    execute: (action) => {
        if (!getWritableMidiClipReplayGuardForBatch(action.payload.clipId)) {
            return { status: 'conflict' };
        }
        const written = setAllVelocities(action.payload.clipId, action.payload.velocity);
        return { status: written ? 'written' : 'no-write' };
    },
    describe: (action) => prepareSetAllVelocities(action).description,
    isNoop: (action) => prepareSetAllVelocities(action).isNoop,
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
    undoable: true,
});
