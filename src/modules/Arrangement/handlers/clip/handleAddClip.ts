import { commitRedoInverseCapture } from '#/modules/Command/useCases';
import { serializeMidiStateForClips } from '#/modules/MIDI/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { getTrackEligibility } from '../../stores/trackEligibility';
import { addClip } from '../../useCases/clip/addClip';
import { getNextAppActionClipId } from '../../useCases/clip/getNextAppActionClipId';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { getPlannedTrackState } from '../getPlannedTrackState';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';
import { isAddClipSessionEntry } from '../validateCreationSessionEntries';

import { prepareCreatedClipRedoGuard } from './prepareCreatedClipRedoGuard';
import { admitWriteTargets } from './writeProtection';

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

function findLiveTrack(trackId: string) {
    return getTrackStoreState()?.tracks.find((track) => track.id === trackId);
}

function clipIdExists(clipId: string): boolean {
    const state = getTrackStoreState();
    if (!state) {
        return false;
    }
    if (Array.isArray(state.ghostClips) && state.ghostClips.some((clip) => clip.id === clipId)) {
        return true;
    }
    return state.tracks.some(
        (track) =>
            track.clips.some((clip) => clip.id === clipId) ||
            track.alternatives.some((alternative) => alternative.clips.some((clip) => clip.id === clipId))
    );
}

function hasValidClipSpan(startBeat: number, endBeat: number): boolean {
    return Number.isFinite(startBeat) && Number.isFinite(endBeat) && startBeat >= 0 && endBeat > startBeat;
}

function priorActionRetiresClipId(priorActions: readonly AppAction[], clipId: string): boolean {
    const owningTrackId = getTrackStoreState()?.tracks.find(
        (track) =>
            track.clips.some((clip) => clip.id === clipId) ||
            track.alternatives.some((alternative) => alternative.clips.some((clip) => clip.id === clipId))
    )?.id;
    return priorActions.some(
        (prior) =>
            ((prior.type === 'removeClip' ||
                prior.type === 'discardDuplicatedClip' ||
                prior.type === 'discardDrawnClip') &&
                prior.payload.clipId === clipId) ||
            (owningTrackId !== undefined && prior.type === 'removeTrack' && prior.payload.trackId === owningTrackId)
    );
}

function canReplayAddClipOnTrack(
    alpha: Extract<AppAction, { type: 'addClip' }>,
    liveTrack: ReturnType<typeof findLiveTrack>
): boolean {
    return (
        liveTrack !== undefined &&
        getTrackEligibility(liveTrack.kind).acceptsClipAdd &&
        hasValidClipSpan(alpha.payload.startBeat, alpha.payload.endBeat)
    );
}

export const handleAddClip = createHandler<'addClip'>({
    canReportConflict: true,
    admitForwardDispatch: admitWriteTargets((action: Extract<AppAction, { type: 'addClip' }>) => ({
        trackIds: [action.payload.trackId],
    })),
    validateSessionEntry: isAddClipSessionEntry,
    validate: (action, context) => {
        const track = getPlannedTrackState(context, action.payload.trackId);
        if (
            track === null ||
            track.frozen === true ||
            !getTrackEligibility(track.kind).acceptsClipAdd ||
            !hasValidClipSpan(action.payload.startBeat, action.payload.endBeat)
        ) {
            return false;
        }
        if (action.payload.id !== undefined && clipIdExists(action.payload.id)) {
            return priorActionRetiresClipId(context.actions.slice(0, context.actionIndex), action.payload.id);
        }
        return true;
    },
    execute: (alpha, context) => {
        const state = getAddClipState(alpha);
        if (clipIdExists(state.clipId)) {
            return { status: 'conflict' };
        }
        const liveTrack = findLiveTrack(alpha.payload.trackId);
        if (liveTrack?.frozen === true) {
            return { status: 'conflict' };
        }
        if (context?.replaysRecordedHistory === true && !canReplayAddClipOnTrack(alpha, liveTrack)) {
            return { status: 'conflict' };
        }
        const clip = addClip({ ...alpha.payload, id: state.clipId });
        if (!clip) {
            if (context?.replaysRecordedHistory === true) {
                return { status: 'conflict' };
            }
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
