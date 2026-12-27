import { commitRedoInverseCapture } from '#/modules/Command/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerNoopContext, type HandlerValidationContext } from '#/utils/handlerContract';

import { type GeneratedMidiStateGuard } from '../../events/arrangementClipSnapshots';
import { resolveEligibleClipWriteTarget } from '../../stores/resolveEligibleClipWriteTarget';
import { duplicateClipCore } from '../../useCases/clip/duplicateClipCore';
import { prepareDuplicateClipTargetId } from '../../useCases/clip/prepareDuplicateClipTargetId';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';
import { isDuplicateClipAtSessionEntry } from '../validateCreationSessionEntries';

import { clipIdExists } from './clipIdExists';
import { createdClipMidiCapture } from './createdClipMidiCapture';
import { prepareCreatedClipRedoGuard } from './prepareCreatedClipRedoGuard';
import { stampCreatedClipStateGuard } from './stampCreatedClipStateGuard';
import { admitWriteTargets, findWriteProtectionRefusal } from './writeProtection';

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

function findDestinationProtectionRefusal(action: DuplicateClipAtAction): string | null {
    return findWriteProtectionRefusal({ trackIds: [action.payload.destinationTrackId] });
}

function isDuplicateClipAtNoop(action: DuplicateClipAtAction, context?: HandlerNoopContext): boolean {
    if (context?.replaysRecordedHistory === true) {
        return false;
    }
    if (!Number.isFinite(action.payload.startBeat) || action.payload.startBeat < 0) {
        return true;
    }
    const sourceTarget = resolveEligibleClipWriteTarget({ clipId: action.payload.clipId });
    if (sourceTarget.status !== 'eligible' || !('clipId' in sourceTarget)) {
        return true;
    }
    if (resolveEligibleClipWriteTarget({ trackId: action.payload.destinationTrackId }).status !== 'eligible') {
        return true;
    }
    const targetClipId = action.payload.targetClipId;
    if (targetClipId === undefined) {
        return false;
    }
    return (
        targetClipId.length === 0 ||
        clipIdExists(targetClipId) ||
        resolveEligibleClipWriteTarget({ clipId: targetClipId }).status !== 'missing'
    );
}

function findDuplicateAtExecutionConflict(
    action: DuplicateClipAtAction,
    targetClipId: string
): { status: 'conflict'; reason?: string } | null {
    if (!Number.isFinite(action.payload.startBeat) || action.payload.startBeat < 0) {
        return { status: 'conflict' };
    }
    const sourceTarget = resolveEligibleClipWriteTarget({ clipId: action.payload.clipId });
    if (sourceTarget.status !== 'eligible' || !('clipId' in sourceTarget)) {
        return { status: 'conflict' };
    }
    if (resolveEligibleClipWriteTarget({ trackId: action.payload.destinationTrackId }).status !== 'eligible') {
        return { status: 'conflict' };
    }
    const protectionRefusal = findDestinationProtectionRefusal(action);
    if (protectionRefusal !== null) {
        return { status: 'conflict', reason: protectionRefusal };
    }
    if (
        targetClipId.length === 0 ||
        clipIdExists(targetClipId) ||
        resolveEligibleClipWriteTarget({ clipId: targetClipId }).status !== 'missing'
    ) {
        return { status: 'conflict' };
    }
    return null;
}

export const handleDuplicateClipAt = createHandler<'duplicateClipAt'>({
    canReportConflict: true,
    admitForwardDispatch: admitWriteTargets((action: DuplicateClipAtAction) => ({
        trackIds: [action.payload.destinationTrackId],
    })),
    // Batch co-execution (grouped per-clip duplicate dispatches, grouped redo)
    // preflights the state the action assumes — source present and eligible,
    // destination track eligible, copy id still fresh — and refuses the whole
    // batch on a hazard. Single-action dispatch never calls validate.
    validate: (action, context) => {
        if (!Number.isFinite(action.payload.startBeat) || action.payload.startBeat < 0) {
            return false;
        }
        const sourceTarget = resolveEligibleClipWriteTarget({ clipId: action.payload.clipId });
        if (sourceTarget.status !== 'eligible' || !('clipId' in sourceTarget)) {
            return false;
        }
        if (resolveEligibleClipWriteTarget({ trackId: action.payload.destinationTrackId }).status !== 'eligible') {
            return false;
        }
        const targetClipId = getDuplicateClipAtState(action).targetClipId;
        if (
            clipIdExists(targetClipId) ||
            resolveEligibleClipWriteTarget({ clipId: targetClipId }).status !== 'missing'
        ) {
            return false;
        }
        return findDestinationProtectionRefusal(action) === null && batchMembersAreIndependent(action, context);
    },
    validationRefusalReason: findDestinationProtectionRefusal,
    materializeCommandArguments: (action) => {
        ensureTargetClipId(action);
    },
    prepareAbort: (action) => () => createdClipMidiCapture({ phase: 'discard', action }),
    execute: (action, context) => {
        const state = getDuplicateClipAtState(action);
        const conflict = findDuplicateAtExecutionConflict(action, state.targetClipId);
        if (conflict !== null) {
            return conflict;
        }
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
                if (context?.replaysRecordedHistory === true) {
                    return { status: 'conflict' };
                }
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
    isNoop: isDuplicateClipAtNoop,
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    validateSessionEntry: isDuplicateClipAtSessionEntry,
});
