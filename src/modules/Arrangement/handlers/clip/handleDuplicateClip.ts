import { commitRedoInverseCapture } from '#/modules/Command/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { type GeneratedMidiStateGuard } from '../../events/arrangementClipSnapshots';
import { duplicateClip } from '../../useCases/clip/duplicateClip';
import { prepareDuplicateClipTargetId } from '../../useCases/clip/prepareDuplicateClipTargetId';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { findClipCopyRefusal } from './findClipCopyRefusal';
import { prepareCreatedClipRedoGuard } from './prepareCreatedClipRedoGuard';
import { stampCreatedClipStateGuard } from './stampCreatedClipStateGuard';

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

function findDuplicateClipRefusal(action: DuplicateClipAction): string | null {
    return findClipCopyRefusal({ clipId: action.payload.clipId, targetClipId: action.payload.targetClipId });
}

function isDuplicateClipNoop(action: DuplicateClipAction): boolean {
    return findDuplicateClipRefusal(action) !== null;
}

function findOwningTrackId(clipId: string): string | undefined {
    return getTrackStoreState()?.tracks.find((track) => track.clips.some((clip) => clip.id === clipId))?.id;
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
    // A lone dispatch of a copy that cannot be made (source missing or off a
    // clip-holding track, copy id taken) stays a silent no-op because isNoop
    // reads the same predicate; only a batch refuses it and names the cause. A
    // batch also applies the owning-track independence rule above.
    validate: (action, context) => !isDuplicateClipNoop(action) && batchLeavesOwningTrackInPlace(action, context),
    validationRefusalReason: findDuplicateClipRefusal,
    materializeCommandArguments: (action) => {
        ensureTargetClipId(action);
    },
    execute: (alpha) => {
        const state = getDuplicateClipState(alpha);
        const succeeded = duplicateClip({
            clipId: alpha.payload.clipId,
            targetClipId: state.targetClipId,
        });
        if (!succeeded) {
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
    undoable: true,
});
