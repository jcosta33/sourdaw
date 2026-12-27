import { commitRedoInverseCapture } from '#/modules/Command/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { type GeneratedMidiStateGuard } from '../../events/arrangementClipSnapshots';
import { getTrackEligibility } from '../../stores/trackEligibility';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { createPatternInstance } from '../../useCases/patternInstance/createPatternInstance';
import { prepareCreatedClipRedoGuard } from '../clip/prepareCreatedClipRedoGuard';
import { stampCreatedClipStateGuard } from '../clip/stampCreatedClipStateGuard';
import { admitWriteTargets, findWriteProtectionRefusal } from '../clip/writeProtection';

import { isCreatePatternInstanceSessionEntry } from './isCreatePatternInstanceSessionEntry';

type CreateAction = Extract<AppAction, { type: 'createPatternInstance' }>;
type CreationState = {
    targetClipId: string;
    guard: GeneratedMidiStateGuard;
    describedValid: boolean;
    stageRedoGuard?: (action: AppAction) => void;
};
const states = new WeakMap<CreateAction, CreationState>();

function getState(action: CreateAction): CreationState {
    const previous = states.get(action);
    if (previous) {
        return previous;
    }
    const targetClipId = action.payload.targetClipId ?? `clip-inst-${crypto.randomUUID()}`;
    action.payload.targetClipId = targetClipId;
    const state: CreationState = {
        targetClipId,
        guard: { entityJson: '', midiByClipIdJson: '' },
        describedValid: false,
    };
    states.set(action, state);
    return state;
}

function findSourceClip(sourceClipId: string) {
    return getTrackStoreState()
        ?.tracks.flatMap((track) => track.clips)
        .find((clip) => clip.id === sourceClipId);
}

function clipExists(clipId: string): boolean {
    const state = getTrackStoreState();
    return (
        state?.ghostClips?.some((clip) => clip.id === clipId) === true ||
        state?.tracks.some(
            (track) =>
                track.clips.some((clip) => clip.id === clipId) ||
                track.alternatives.some((alternative) => alternative.clips.some((clip) => clip.id === clipId))
        ) === true
    );
}

function findSourceRefusal(sourceClipId: string): string | null {
    const source = findSourceClip(sourceClipId);
    if (!source) {
        return `Clip "${sourceClipId}" does not exist`;
    }
    if (source.type !== 'midi') {
        return `Clip "${sourceClipId}" is not a MIDI clip, so it has no pattern to instance`;
    }
    return null;
}

/** The batch is a singleton, so the live stores are the state this action plans against. */
function findRefusal(action: CreateAction): string | null {
    const { sourceClipId, targetTrackId, startBeat, targetClipId } = action.payload;
    if (!Number.isFinite(startBeat) || startBeat < 0) {
        return 'The start beat must be a finite, non-negative beat';
    }
    if (targetClipId !== undefined && targetClipId.trim() === '') {
        return 'The instance clip ID must not be empty';
    }
    const sourceRefusal = findSourceRefusal(sourceClipId);
    if (sourceRefusal !== null) {
        return sourceRefusal;
    }
    const destination = getTrackStoreState()?.tracks.find((track) => track.id === targetTrackId);
    if (!destination) {
        return `Track "${targetTrackId}" does not exist`;
    }
    if (destination.kind !== 'midi') {
        return `Track "${targetTrackId}" is not a MIDI track, so it cannot host a pattern instance`;
    }
    const protectionRefusal = findWriteProtectionRefusal({ trackIds: [targetTrackId] });
    if (protectionRefusal !== null) {
        return protectionRefusal;
    }
    if (targetClipId !== undefined && clipExists(targetClipId)) {
        return `Clip "${targetClipId}" already exists`;
    }
    return null;
}

export const handleCreatePatternInstance = createHandler<'createPatternInstance'>({
    canReportConflict: true,
    batchExecution: 'singleton',
    validate: (action) => findRefusal(action) === null,
    validationRefusalReason: findRefusal,
    compensationRefusalReason: findRefusal,
    admitForwardDispatch: admitWriteTargets((action: CreateAction) => ({ trackIds: [action.payload.targetTrackId] })),
    validateSessionEntry: isCreatePatternInstanceSessionEntry,
    materializeCommandArguments: (action) => {
        getState(action);
    },
    execute: (alpha, context) => {
        const state = getState(alpha);
        const conflictOnRefusal = state.describedValid || context?.replaysRecordedHistory === true;
        if (conflictOnRefusal && findWriteProtectionRefusal({ trackIds: [alpha.payload.targetTrackId] }) !== null) {
            return { status: 'conflict' };
        }
        const instanceId = createPatternInstance(
            alpha.payload.sourceClipId,
            alpha.payload.targetTrackId,
            alpha.payload.startBeat,
            state.targetClipId
        );
        if (instanceId === null) {
            return conflictOnRefusal ? { status: 'conflict' } : { status: 'no-write' };
        }
        stampCreatedClipStateGuard(state.guard, instanceId);
        if (state.stageRedoGuard) {
            state.stageRedoGuard(alpha);
            return {
                status: 'written',
                afterCommit: () => {
                    // Command settles the staged capture with its owning publication.
                },
                afterAmbiguousCommit: () => {
                    commitRedoInverseCapture({ phase: 'discard', actions: [alpha] });
                },
            };
        }
        return { status: 'written' };
    },
    undoable: true,
    describe: (action, context) => {
        const state = getState(action);
        const source = findSourceClip(action.payload.sourceClipId);
        const destination = getTrackStoreState()?.tracks.find((track) => track.id === action.payload.targetTrackId);
        state.describedValid =
            Number.isFinite(action.payload.startBeat) &&
            action.payload.startBeat >= 0 &&
            state.targetClipId.trim().length > 0 &&
            source?.type === 'midi' &&
            destination !== undefined &&
            getTrackEligibility(destination.kind).acceptsClipAdd &&
            findWriteProtectionRefusal({ trackIds: [action.payload.targetTrackId] }) === null &&
            !clipExists(state.targetClipId);
        if (!source) {
            return { label: 'Create Pattern Instance', inverseAction: null };
        }
        state.stageRedoGuard = prepareCreatedClipRedoGuard({
            recordedRedo: context?.recordedRedo,
            clipId: state.targetClipId,
            guard: state.guard,
        });
        return {
            label: 'Create Pattern Instance',
            inverseAction: {
                type: 'discardDuplicatedClip',
                payload: { clipId: state.targetClipId, generatedMidiStateGuard: state.guard },
            },
        };
    },
});
