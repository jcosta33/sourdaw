import { commitRedoInverseCapture } from '#/modules/Command/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { type GeneratedMidiStateGuard } from '../../events/arrangementClipSnapshots';
import { duplicateClipCore } from '../../useCases/clip/duplicateClipCore';
import { prepareDuplicateClipTargetId } from '../../useCases/clip/prepareDuplicateClipTargetId';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';
import { isDuplicateClipAtSessionEntry } from '../validateCreationSessionEntries';

import { createdClipMidiCapture } from './createdClipMidiCapture';
import { findClipCopyRefusal } from './findClipCopyRefusal';
import { prepareCreatedClipRedoGuard } from './prepareCreatedClipRedoGuard';
import { stampCreatedClipStateGuard } from './stampCreatedClipStateGuard';

type DuplicateClipAtAction = Extract<AppAction, { type: 'duplicateClipAt' }>;

type DuplicateClipAtState = {
    targetClipId: string;
    generatedMidiStateGuard: GeneratedMidiStateGuard;
    stageRedoGuard?: (action: AppAction) => void;
};

const duplicateClipAtStates = new WeakMap<object, DuplicateClipAtState>();

function ensureTargetClipId(action: DuplicateClipAtAction): string {
    if (action.payload.targetClipId) {
        return action.payload.targetClipId;
    }
    const targetClipId = prepareDuplicateClipTargetId();
    action.payload.targetClipId = targetClipId;
    return targetClipId;
}

function getDuplicateClipAtState(action: DuplicateClipAtAction): DuplicateClipAtState {
    const existing = duplicateClipAtStates.get(action);
    if (existing) {
        return existing;
    }
    const state = {
        targetClipId: ensureTargetClipId(action),
        generatedMidiStateGuard: { entityJson: '', midiByClipIdJson: '' },
    };
    duplicateClipAtStates.set(action, state);
    return state;
}

/**
 * Batch members of this handler must be mutually independent: each member reads
 * its source clip and its destination track and writes only its own fresh copy
 * id, so a member whose source another member removes, whose destination track
 * another member removes or restores, or whose copy id another member claims
 * would preflight against state its siblings rewrite — wedging the grouped
 * undo that replays the batch. Same-target collisions are checked explicitly
 * because two members claiming one copy id would otherwise both "create" it.
 */
function batchMembersAreIndependent(action: DuplicateClipAtAction, context: HandlerValidationContext): boolean {
    const otherMembers = context.actions.filter((_, index) => index !== context.actionIndex);
    if (otherMembers.length === 0) {
        return true;
    }
    const claimsSameCopyId = otherMembers.some(
        (member) => member.type === 'duplicateClipAt' && member.payload.targetClipId === action.payload.targetClipId
    );
    if (claimsSameCopyId) {
        return false;
    }
    return !otherMembers.some(
        (member) =>
            ((member.type === 'removeClip' || member.type === 'restoreClip') &&
                member.payload.clipId === action.payload.clipId) ||
            ((member.type === 'removeTrack' || member.type === 'restoreTrack') &&
                member.payload.trackId === action.payload.destinationTrackId)
    );
}

function findDuplicateClipAtRefusal(action: DuplicateClipAtAction): string | null {
    return findClipCopyRefusal({
        clipId: action.payload.clipId,
        destinationTrackId: action.payload.destinationTrackId,
        targetClipId: getDuplicateClipAtState(action).targetClipId,
    });
}

export const handleDuplicateClipAt = createHandler<'duplicateClipAt'>({
    // Every route refuses a copy that cannot be made (source present and on a
    // track that holds clips, destination track holds clips, copy id fresh) and
    // names the cause; a batch (grouped per-clip duplicates, grouped redo) also
    // refuses members that are not independent of each other.
    validate: (action, context) =>
        findDuplicateClipAtRefusal(action) === null && batchMembersAreIndependent(action, context),
    validationRefusalReason: findDuplicateClipAtRefusal,
    materializeCommandArguments: (action) => {
        ensureTargetClipId(action);
    },
    prepareAbort: (action) => () => createdClipMidiCapture({ phase: 'discard', action }),
    execute: (action) => {
        const state = getDuplicateClipAtState(action);
        const capture = createdClipMidiCapture({ phase: 'prepare', action, clipId: state.targetClipId });
        try {
            const created = duplicateClipCore({
                clipId: action.payload.clipId,
                targetClipId: state.targetClipId,
                destinationTrackId: action.payload.destinationTrackId,
                computeStartBeat: () => action.payload.startBeat,
                captureMidiOutput: (output) => capture?.stage(output.target),
            });
            if (!created) {
                capture?.discard();
                return toHandlerExecutionResult(false);
            }
            capture?.complete();
            stampCreatedClipStateGuard(state.generatedMidiStateGuard, state.targetClipId);
            state.stageRedoGuard?.(action);
            const discard = () => createdClipMidiCapture({ phase: 'discard', action });
            return {
                status: 'written',
                afterCommit: discard,
                afterAmbiguousCommit: () => {
                    discard();
                    commitRedoInverseCapture({ phase: 'discard', actions: [action] });
                },
            };
        } catch (error) {
            capture?.discard();
            throw error;
        }
    },
    describe: (action, context) => {
        const state = getDuplicateClipAtState(action);
        state.stageRedoGuard = prepareCreatedClipRedoGuard({
            recordedRedo: context?.recordedRedo,
            clipId: state.targetClipId,
            guard: state.generatedMidiStateGuard,
        });
        return {
            label: 'Duplicate clip at destination',
            inverseAction: {
                type: 'discardDuplicatedClip',
                payload: { clipId: state.targetClipId, generatedMidiStateGuard: state.generatedMidiStateGuard },
            },
        };
    },
    undoable: true,
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    validateSessionEntry: isDuplicateClipAtSessionEntry,
});
