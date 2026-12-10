import { commitRedoInverseCapture } from '#/modules/Command/useCases';
import { serializeMidiStateForClips } from '#/modules/MIDI/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { addClip } from '../../useCases/clip/addClip';
import { getNextAppActionClipId } from '../../useCases/clip/getNextAppActionClipId';
import { getPlannedTrackState } from '../getPlannedTrackState';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';
import { isAddClipSessionEntry } from '../validateCreationSessionEntries';

import { prepareCreatedClipRedoGuard } from './prepareCreatedClipRedoGuard';

type AddClipAction = { payload: { id?: string } };

type AddClipState = {
    clipId: string;
    generatedMidiStateGuard: { entityJson: string; midiByClipIdJson: string };
    stageRedoGuard?: (action: AppAction) => void;
};

const addClipStates = new WeakMap<object, AddClipState>();

function getAddClipState(action: AddClipAction): AddClipState {
    const existing = addClipStates.get(action);
    if (existing) {
        return existing;
    }
    const state = {
        clipId: action.payload.id ?? getNextAppActionClipId(),
        generatedMidiStateGuard: { entityJson: '', midiByClipIdJson: '' },
    };
    addClipStates.set(action, state);
    return state;
}

function findAddClipRefusal(
    action: Extract<AppAction, { type: 'addClip' }>,
    context: HandlerValidationContext
): string | null {
    const { trackId, startBeat, endBeat } = action.payload;
    const track = getPlannedTrackState(context, trackId);
    if (track === null) {
        return `Track "${trackId}" is not in the project`;
    }
    if (track.frozen === true) {
        return `Track "${trackId}" is frozen`;
    }
    if (!Number.isFinite(startBeat) || !Number.isFinite(endBeat) || startBeat < 0 || endBeat <= startBeat) {
        return 'The clip must start at or after beat 0 and end after it starts';
    }
    return null;
}

export const handleAddClip = createHandler<'addClip'>({
    validateSessionEntry: isAddClipSessionEntry,
    validate: (action, context) => findAddClipRefusal(action, context) === null,
    validationRefusalReason: findAddClipRefusal,
    execute: (alpha) => {
        const state = getAddClipState(alpha);
        const clip = addClip({ ...alpha.payload, id: state.clipId });
        if (!clip) {
            return toHandlerExecutionResult(false);
        }
        state.generatedMidiStateGuard.entityJson = JSON.stringify(clip);
        state.generatedMidiStateGuard.midiByClipIdJson = serializeMidiStateForClips([clip.id]);
        if (state.stageRedoGuard) {
            state.stageRedoGuard(alpha);
            return {
                status: 'written',
                afterCommit: () => {
                    // Command settles every staged inverse together after these effects complete.
                },
                afterAmbiguousCommit: () => {
                    commitRedoInverseCapture({ phase: 'discard', actions: [alpha] });
                },
            };
        }
        return toHandlerExecutionResult(true);
    },
    describe: (alpha, context) => {
        const state = getAddClipState(alpha);
        state.stageRedoGuard = prepareCreatedClipRedoGuard({
            recordedRedo: context?.recordedRedo,
            clipId: state.clipId,
            guard: state.generatedMidiStateGuard,
        });
        return {
            label: `Add clip "${alpha.payload.name}"`,
            inverseAction: {
                type: 'discardDuplicatedClip',
                payload: { clipId: state.clipId, generatedMidiStateGuard: state.generatedMidiStateGuard },
            },
            redoAction: { type: 'addClip', payload: { ...alpha.payload, id: state.clipId } },
        };
    },
    undoable: true,
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
});
