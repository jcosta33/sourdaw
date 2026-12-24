import { commitRedoInverseCapture } from '#/modules/Command/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerNoopContext, type HandlerValidationContext } from '#/utils/handlerContract';

import { type GeneratedMidiStateGuard } from '../../events/arrangementClipSnapshots';
import { resolveEligibleClipWriteTarget } from '../../stores/resolveEligibleClipWriteTarget';
import { duplicateClip } from '../../useCases/clip/duplicateClip';
import { prepareDuplicateClipTargetId } from '../../useCases/clip/prepareDuplicateClipTargetId';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { clipIdExists } from './clipIdExists';
import { isDuplicateClipSessionEntry } from './isDuplicateClipSessionEntry';
import { prepareCreatedClipRedoGuard } from './prepareCreatedClipRedoGuard';
import { stampCreatedClipStateGuard } from './stampCreatedClipStateGuard';
import { admitWriteTargets, findWriteProtectionRefusal } from './writeProtection';

type DuplicateClipAction = { payload: { clipId: string; targetClipId?: string } };

type DuplicateClipState = {
    targetClipId: string;
    generatedMidiStateGuard: GeneratedMidiStateGuard;
    stageRedoGuard?: (action: AppAction) => void;
};

const duplicateClipStates = new WeakMap<object, DuplicateClipState>();

function ensureTargetClipId(action: DuplicateClipAction): string {
    if (action.payload.targetClipId) {
        return action.payload.targetClipId;
    }
    const targetClipId = prepareDuplicateClipTargetId();
    action.payload.targetClipId = targetClipId;
    return targetClipId;
}

function getDuplicateClipState(action: DuplicateClipAction): DuplicateClipState {
    const existing = duplicateClipStates.get(action);
    if (existing) {
        return existing;
    }
    const state = {
        targetClipId: ensureTargetClipId(action),
        generatedMidiStateGuard: { entityJson: '', midiByClipIdJson: '' },
    };
    duplicateClipStates.set(action, state);
    return state;
}

function isDuplicateClipNoop(action: DuplicateClipAction, context?: HandlerNoopContext): boolean {
    if (context?.replaysRecordedHistory === true) {
        return false;
    }
    const sourceTarget = resolveEligibleClipWriteTarget({ clipId: action.payload.clipId });
    if (sourceTarget.status !== 'eligible' || !('clipId' in sourceTarget)) {
        return true;
    }

    const destinationTarget = resolveEligibleClipWriteTarget({ trackId: sourceTarget.trackId });
    if (destinationTarget.status !== 'eligible') {
        return true;
    }

    const targetClipId = action.payload.targetClipId;
    if (targetClipId === undefined) {
        return false;
    }
    if (targetClipId.length === 0) {
        return true;
    }

    return clipIdExists(targetClipId) || resolveEligibleClipWriteTarget({ clipId: targetClipId }).status !== 'missing';
}

function findOwningTrackId(clipId: string): string | undefined {
    return getTrackStoreState()?.tracks.find((track) => track.clips.some((clip) => clip.id === clipId))?.id;
}

function findDestinationProtectionRefusal(action: DuplicateClipAction): string | null {
    const trackId = findOwningTrackId(action.payload.clipId);
    return trackId === undefined ? null : findWriteProtectionRefusal({ trackIds: [trackId] });
}

/**
 * The copy and its discard inverse live on the source clip's owning track, so a
 * batch member that removes or restores that track breaks the pair: the member's
 * own track snapshot pre-dates the copy and can never validate the discard's
 * guard, wedging the grouped undo that replays the batch. Same-clip
 * compositions (a duplicate beside a removeClip of the source) are sound in
 * both orders and stay admitted.
 */
function batchLeavesOwningTrackInPlace(action: DuplicateClipAction, context: HandlerValidationContext): boolean {
    const otherMembers = context.actions.filter((_, index) => index !== context.actionIndex);
    if (otherMembers.length === 0) {
        return true;
    }
    const owningTrackId = findOwningTrackId(action.payload.clipId);
    return (
        !owningTrackId ||
        !otherMembers.some(
            (member) =>
                (member.type === 'removeTrack' || member.type === 'restoreTrack') &&
                member.payload.trackId === owningTrackId
        )
    );
}

export const handleDuplicateClip = createHandler<'duplicateClip'>({
    canReportConflict: true,
    admitForwardDispatch: admitWriteTargets((action: DuplicateClipAction) => {
        const trackId = findOwningTrackId(action.payload.clipId);
        return trackId === undefined ? {} : { trackIds: [trackId] };
    }),
    // Batch co-execution preflights the same applicability bar `isNoop` encodes
    // for the single-action route (source and destination eligible, target id
    // fresh) plus the owning-track independence rule above. Single-action
    // dispatch never calls validate.
    validate: (action, context) =>
        !isDuplicateClipNoop(action) &&
        findDestinationProtectionRefusal(action) === null &&
        batchLeavesOwningTrackInPlace(action, context),
    validationRefusalReason: findDestinationProtectionRefusal,
    materializeCommandArguments: (action) => {
        ensureTargetClipId(action);
    },
    execute: (alpha, context) => {
        const state = getDuplicateClipState(alpha);
        const sourceTarget = resolveEligibleClipWriteTarget({ clipId: alpha.payload.clipId });
        if (sourceTarget.status !== 'eligible' || !('clipId' in sourceTarget)) {
            return { status: 'conflict' };
        }
        if (resolveEligibleClipWriteTarget({ trackId: sourceTarget.trackId }).status !== 'eligible') {
            return { status: 'conflict' };
        }
        const protectionRefusal = findDestinationProtectionRefusal(alpha);
        if (protectionRefusal !== null) {
            return { status: 'conflict', reason: protectionRefusal };
        }
        if (
            state.targetClipId.length === 0 ||
            clipIdExists(state.targetClipId) ||
            resolveEligibleClipWriteTarget({ clipId: state.targetClipId }).status !== 'missing'
        ) {
            return { status: 'conflict' };
        }
        const succeeded = duplicateClip({
            clipId: alpha.payload.clipId,
            targetClipId: state.targetClipId,
        });
        if (!succeeded) {
            if (context?.replaysRecordedHistory === true) {
                return { status: 'conflict' };
            }
            return toHandlerExecutionResult(false);
        }
        stampCreatedClipStateGuard(state.generatedMidiStateGuard, state.targetClipId);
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
        const state = getDuplicateClipState(alpha);
        state.stageRedoGuard = prepareCreatedClipRedoGuard({
            recordedRedo: context?.recordedRedo,
            clipId: state.targetClipId,
            guard: state.generatedMidiStateGuard,
        });
        return {
            label: 'Duplicate clip',
            inverseAction: {
                type: 'discardDuplicatedClip',
                payload: { clipId: state.targetClipId, generatedMidiStateGuard: state.generatedMidiStateGuard },
            },
        };
    },
    isNoop: isDuplicateClipNoop,
    validateSessionEntry: isDuplicateClipSessionEntry,
    undoable: true,
});
