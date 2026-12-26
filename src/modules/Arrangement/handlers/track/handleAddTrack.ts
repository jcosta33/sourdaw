import { hostsPadOutputs, resolveToasterPadBinding } from '#/modules/AudioEngine/useCases';
import { captureProjectRootIdentity, DOC_PREFIX_ROOT, getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerMaterializationContext } from '#/utils/handlerContract';

import { shouldCreateLiveTrackStrip } from '../../stores/trackEligibility';
import { sanitizeTrackSnapshot, type Track } from '../../stores/trackStore';
import { addTrack } from '../../useCases/addTrack';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { projectTrackToLiveStrip } from '../../useCases/projectTrackToLiveStrip';
import {
    getRuntimeTrackStripInitializationPostCommitFailure,
    type RuntimeTrackStripInitializationPostCommitError,
} from '../../useCases/runtimeTrackStripPostCommit';
import { planDefaultTrackName } from '../planDefaultTrackName';
import { hasAnyProjectEntityIdCollision } from '../projectEntityIdCollision';
import { isAddTrackSessionEntry } from '../validateCreationSessionEntries';

import { ensureStableCreationInputs, pinCreationIdentity } from './pinTrackCreationInputs';

type AddTrackAction = Extract<AppAction, { type: 'addTrack' }>;

/** The track's name: the caller's, or the kind's next default, pinned on the
 *  action so undo, redo and replay reproduce it rather than recompute it. */
function ensureTrackName(action: AddTrackAction, context?: HandlerMaterializationContext): string {
    if (action.payload.name === undefined) {
        action.payload.name = planDefaultTrackName(action.payload.kind, context);
    }
    return action.payload.name;
}

// Guards for tracks this handler creates, keyed by action so describe-time
// inverses can be finalized with the created entity once execute lands —
// the same pattern handleCreateBus uses to keep its discard inverse
// reapply-guarded inside atomic batches.
const pendingCreatedTrackGuards = new WeakMap<object, { entityJson: string; midiByClipIdJson: string }>();

function addTrackCreationIds(action: AddTrackAction): { trackId: string; entityIds: string[] } {
    const trackId = ensureStableCreationInputs(action);
    const identity = pinCreationIdentity(action.payload);
    const entityIds = [trackId, identity.initialAlternativeId];
    if (action.payload.initialDeviceId !== undefined) {
        entityIds.push(action.payload.initialDeviceId);
    }
    return { trackId, entityIds };
}

function executeAddTrackAction(action: AddTrackAction, context?: HandlerMaterializationContext) {
    const providedId = action.payload.id;
    if (providedId !== undefined && getTrackStoreState()?.tracks.some((candidate) => candidate.id === providedId)) {
        pendingCreatedTrackGuards.delete(action);
        return { status: 'conflict' as const };
    }
    const { trackId, entityIds } = addTrackCreationIds(action);
    if (providedId === undefined && getTrackStoreState()?.tracks.some((candidate) => candidate.id === trackId)) {
        pendingCreatedTrackGuards.delete(action);
        return { status: 'conflict' as const };
    }
    if (hasAnyProjectEntityIdCollision(entityIds)) {
        pendingCreatedTrackGuards.delete(action);
        return { status: 'conflict' as const };
    }
    const name = ensureTrackName(action, context);
    const projectRoot = action.payload.parentId ? captureProjectRootIdentity() : undefined;
    const track = addTrack({ ...action.payload, name });
    if (!track) {
        return { status: 'no-write' as const };
    }
    const guard = pendingCreatedTrackGuards.get(action);
    if (guard) {
        guard.entityJson = JSON.stringify(track);
    }
    return {
        status: 'written' as const,
        ...createRoutedPadStripEffect(track, projectRoot),
    };
}

function createRoutedPadStripEffect(track: Track, projectRoot: string | undefined) {
    if (projectRoot === undefined || !shouldCreateLiveTrackStrip(track, hostsPadOutputs)) {
        return {};
    }
    const tracks = getTrackStoreState()?.tracks;
    const binding = tracks && resolveToasterPadBinding(tracks, track.id);
    if (!binding) {
        return {};
    }

    const { toasterParentTrackId } = binding;
    let failure: RuntimeTrackStripInitializationPostCommitError | undefined;
    function projectCommittedPadStrip(): void {
        if (captureProjectRootIdentity() !== projectRoot) {
            return;
        }
        const document = getCrdtDoc(DOC_PREFIX_ROOT);
        const committed = sanitizeTrackSnapshot(document?.tracks);
        const committedBinding = resolveToasterPadBinding(committed.tracks, track.id);
        if (committedBinding?.toasterParentTrackId !== toasterParentTrackId) {
            return;
        }
        if (failure) {
            throw failure;
        }

        // The Toaster stack stages the parent preset and its child tracks in
        // one command. Let the preset's effect publish the parent before
        // projecting its child's dry route from committed track state.
        const result = projectTrackToLiveStrip({ trackId: track.id });
        failure = getRuntimeTrackStripInitializationPostCommitFailure(result, track.id);
        if (failure) {
            throw failure;
        }
    }
    return {
        afterCommit: projectCommittedPadStrip,
        afterAmbiguousCommit: projectCommittedPadStrip,
        postCommitEffect: { kind: 'runtime-graph' as const, remediation: 'repair' as const },
    };
}

export const handleAddTrack = createHandler<'addTrack'>({
    canReportConflict: true,
    validateSessionEntry: isAddTrackSessionEntry,
    materializeCommandArgumentsAt: 'execution',
    materializeCommandArguments: (action, context) => {
        ensureTrackName(action, context);
    },
    validate: (action, context) => {
        ensureTrackName(action, context);
        const { trackId, entityIds } = addTrackCreationIds(action);
        const state = getTrackStoreState();
        return (
            state !== null &&
            !state.tracks.some((track) => track.id === trackId) &&
            !hasAnyProjectEntityIdCollision(entityIds, context)
        );
    },
    execute: executeAddTrackAction,
    describe: (action, context) => {
        const name = ensureTrackName(action, context);
        const { trackId, entityIds } = addTrackCreationIds(action);
        const state = getTrackStoreState();
        const collides =
            state === null ||
            state.tracks.some((track) => track.id === trackId) ||
            hasAnyProjectEntityIdCollision(entityIds, context);
        if (collides) {
            return {
                label: `Add ${action.payload.kind} track "${name}"`,
                inverseAction: null,
            };
        }
        // Without the guard, discardCreatedTrack's canReapplyAfterDivergence
        // returns false and any atomic batch containing this action is
        // rejected ("Action compensation is not guarded inside an atomic
        // batch: addTrack") — the prompt fast path's "create N tracks" could
        // never be confirmed.
        const generatedMidiStateGuard = {
            entityJson: '',
            midiByClipIdJson: JSON.stringify({}),
        };
        pendingCreatedTrackGuards.set(action, generatedMidiStateGuard);
        return {
            label: `Add ${action.payload.kind} track "${name}"`,
            inverseAction: {
                type: 'discardCreatedTrack',
                payload: { trackId, generatedMidiStateGuard },
            },
        };
    },
    isNoop: (action, context) => {
        if (context?.replaysRecordedHistory === true) {
            return false;
        }
        const state = getTrackStoreState();
        if (!state) {
            return true;
        }
        const trackId = action.payload.id;
        return trackId !== undefined && state.tracks.some((track) => track.id === trackId);
    },
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: true,
});
