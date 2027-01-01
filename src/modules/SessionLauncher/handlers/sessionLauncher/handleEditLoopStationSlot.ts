import { getAllTracks } from '#/modules/Arrangement/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerDescribeResult, type HandlerExecutionResult } from '#/utils/handlerContract';
import { jsonValuesEqual } from '#/utils/jsonSemanticEquality';
import {
    isCommittedLoopSlot,
    readCommittedLoopSlot,
    type CommittedLoopSlot,
} from '#/utils/loopStationProjectData';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { committedLoopStationStore } from '../../stores/committedLoopStationStore';
import { loopStationProjectRevisionStore } from '../../stores/loopStationProjectRevisionStore';
import { loopStationStore, type LoopSlot } from '../../stores/loopStationStore';
import { loopStationTakePublications } from '../../stores/loopStationTakePublications';
import { clearLoopSlotContent } from '../../useCases/loopStation/clearLoopSlotContent';
import { createEmptyLoopSlot } from '../../useCases/loopStation/createEmptyLoopSlot';
import { loopSlotAudio } from '../../useCases/loopStation/loopSlotAudio';
import { projectCommittedLoopSlots } from '../../useCases/loopStation/projectCommittedLoopSlots';
import { replaceCommittedLoopSlot } from '../../useCases/loopStation/replaceCommittedLoopSlot';
import { stopLoopSlotAudio } from '../../useCases/loopStation/stopLoopSlotAudio';

type Action = Extract<AppAction, { type: 'editLoopStationSlot' }>;
type Payload = Action['payload'];
type Pad = Pick<LoopSlot, 'id' | 'trackId' | 'row' | 'column'>;

function readCommitted(slotId: string): CommittedLoopSlot | undefined {
    return committedLoopStationStore.value?.slots.find((slot) => slot.id === slotId);
}

function readPad(slotId: string): LoopSlot | undefined {
    return loopStationStore.value?.slots.find((slot) => slot.id === slotId);
}

function hasActiveTrack(trackId: string): boolean {
    return getAllTracks().some((track) => track.id === trackId);
}

function samePad(a: Pad, b: Pad): boolean {
    return a.id === b.id && a.trackId === b.trackId && a.row === b.row && a.column === b.column;
}

function toPad({ id, trackId, row, column }: Pad): Pad {
    return { id, trackId, row, column };
}

function canAddPad(pad: Pad): boolean {
    return (
        pad.id.length > 0 &&
        Number.isSafeInteger(pad.row) &&
        pad.row >= 0 &&
        Number.isSafeInteger(pad.column) &&
        pad.column >= 0 &&
        hasActiveTrack(pad.trackId) &&
        !loopStationStore.value?.slots.some(
            (slot) => slot.id === pad.id || (slot.trackId === pad.trackId && slot.row === pad.row)
        )
    );
}

function padEffect(slotId: string, next: LoopSlot | undefined): void {
    const state = loopStationStore.value;
    if (!state) {
        return;
    }
    stopLoopSlotAudio(slotId, true);
    const slots = state.slots.filter((slot) => slot.id !== slotId);
    if (next) {
        slots.push(next);
    }
    loopStationStore.set({ ...state, slots });
}

function stageSlotEdit(
    slotId: string,
    replacement: CommittedLoopSlot | undefined,
    install: () => void
): HandlerExecutionResult {
    const root = captureProjectRootIdentity();
    const normalized = replacement === undefined ? undefined : readCommittedLoopSlot(replacement);
    const changed = !jsonValuesEqual(readCommitted(slotId), normalized);
    if (changed) {
        replaceCommittedLoopSlot(slotId, normalized);
    }
    let published = false;
    const reconcile = () => {
        if (
            published ||
            root !== captureProjectRootIdentity() ||
            !jsonValuesEqual(readCommitted(slotId), normalized)
        ) {
            return;
        }
        published = true;
        try {
            install();
        } finally {
            if (changed) {
                loopStationProjectRevisionStore.set((loopStationProjectRevisionStore.value ?? 0) + 1);
            }
        }
    };
    return {
        status: 'written',
        afterCommit: reconcile,
        afterAmbiguousCommit: reconcile,
        postCommitEffect: { kind: 'runtime-graph', remediation: 'repair' },
    };
}

function completeTake({ slotId, token }: Extract<Payload, { kind: 'completeTake' }>): HandlerExecutionResult {
    const take = loopStationTakePublications.get(token);
    const current = readPad(slotId);
    if (!take || !current || !samePad(take.slot, current) || !take.isCurrent()) {
        return { status: 'no-write' };
    }
    return stageSlotEdit(slotId, take.slot, () => {
        if (take.isCurrent()) {
            take.install();
        } else {
            projectCommittedLoopSlots();
        }
    });
}

/** Puts a committed loop back, over the take named by `replacedBufferId` or into a cleared slot. */
function restoreTake(committed: CommittedLoopSlot, replacedBufferId?: string): Action {
    const payload: Extract<Payload, { kind: 'restore' }> = { kind: 'restore', pad: toPad(committed), committed };
    if (replacedBufferId !== undefined) {
        payload.expectedBufferId = replacedBufferId;
    }
    return { type: 'editLoopStationSlot', payload };
}

function clearTake({ id, audioBufferId }: CommittedLoopSlot): Action {
    return { type: 'editLoopStationSlot', payload: { kind: 'clear', slotId: id, expectedBufferId: audioBufferId } };
}

// A publication token is spent once it commits, so Redo restores the take by value.
function describeTake({ slotId, token }: Extract<Payload, { kind: 'completeTake' }>): HandlerDescribeResult {
    const take = loopStationTakePublications.get(token);
    if (!take) {
        return { label: 'Commit loop take' };
    }
    const previous = readCommitted(slotId);
    const redoAction = restoreTake(take.slot, previous?.audioBufferId);
    if (!previous) {
        return { label: 'Record loop take', inverseAction: clearTake(take.slot), redoAction };
    }
    const inverseAction = restoreTake(previous, take.slot.audioBufferId);
    return { label: 'Change loop overdub', inverseAction, redoAction };
}

function describeSlotEdit({ payload }: Action): HandlerDescribeResult {
    switch (payload.kind) {
        case 'completeTake':
            return describeTake(payload);
        case 'create':
            return {
                label: 'Create loop slot',
                inverseAction: {
                    type: 'editLoopStationSlot',
                    payload: { kind: 'remove', slotId: payload.pad.id },
                } satisfies Action,
            };
        case 'remove': {
            const current = readPad(payload.slotId);
            if (!current) {
                return { label: 'Remove loop slot' };
            }
            return {
                label: 'Remove loop slot',
                inverseAction: { type: 'editLoopStationSlot', payload: { kind: 'create', pad: toPad(current) } },
            };
        }
        case 'clear': {
            const current = readCommitted(payload.slotId);
            if (!current) {
                return { label: 'Clear loop slot' };
            }
            return { label: 'Clear loop slot', inverseAction: restoreTake(current) };
        }
        case 'restore': {
            const replaced = readCommitted(payload.pad.id);
            if (!replaced) {
                return { label: 'Restore loop slot', inverseAction: clearTake(payload.committed) };
            }
            const inverseAction = restoreTake(replaced, payload.committed.audioBufferId);
            return { label: 'Restore loop slot', inverseAction };
        }
    }
    throw new Error('Unknown loop slot edit.');
}

function createPad(pad: Pad): HandlerExecutionResult {
    if (!canAddPad(pad)) {
        return { status: 'conflict', reason: 'The loop slot already exists or its track changed.' };
    }
    return stageSlotEdit(pad.id, undefined, () => {
        if (canAddPad(pad)) {
            padEffect(pad.id, createEmptyLoopSlot(pad));
        }
    });
}

function restoreClearedPad(pad: LoopSlot, payload: Extract<Payload, { kind: 'restore' }>): HandlerExecutionResult {
    if (!samePad(payload.pad, pad) || !isCommittedLoopSlot(payload.committed) || !samePad(payload.committed, pad)) {
        return { status: 'conflict', reason: 'The saved loop does not belong to this slot.' };
    }
    return stageSlotEdit(pad.id, readCommittedLoopSlot(payload.committed), projectCommittedLoopSlots);
}

/**
 * A finished recording drops Redo, so a take undone while any slot records could never come back.
 * Replaying the recording slot would also discard what its recorder has heard.
 */
function refuseReplayWhileRecording(replaysRecordedHistory: boolean | undefined): HandlerExecutionResult | null {
    const isRecording = [...loopSlotAudio.values()].some(
        (owner) => owner.kind === 'capture' || owner.overdub !== undefined
    );
    if (!replaysRecordedHistory || !isRecording) {
        return null;
    }
    notifyUser('Finish or stop the loop recording in progress before using Undo or Redo.', 'warning');
    return { status: 'conflict', blocked: true, reported: true, reason: 'A loop slot is recording.' };
}

// A page reload keeps only the pads that hold a take, so replayed history can meet one that is gone.
function isPadGone(slotId: string): boolean {
    return !readPad(slotId) && !readCommitted(slotId);
}

function readDroppedPad(payload: Exclude<Payload, { kind: 'completeTake' | 'create' }>): LoopSlot | undefined {
    if (payload.kind !== 'restore' || !canAddPad(payload.pad)) {
        return undefined;
    }
    return createEmptyLoopSlot(payload.pad);
}

function editExistingPad(
    payload: Exclude<Payload, { kind: 'completeTake' | 'create' }>,
    replaysRecordedHistory: boolean | undefined
): HandlerExecutionResult {
    if ((payload.kind === 'restore' || payload.kind === 'remove') && !replaysRecordedHistory) {
        return { status: 'conflict', reason: 'This loop slot edit belongs to project history.' };
    }

    const slotId = payload.kind === 'restore' ? payload.pad.id : payload.slotId;
    const pad = readPad(slotId) ?? readDroppedPad(payload);
    // Removing a pad must never take a recorded loop with it, so it expects none.
    const expectedBufferId = payload.kind === 'remove' ? undefined : payload.expectedBufferId;
    if (!pad || !hasActiveTrack(pad.trackId) || readCommitted(slotId)?.audioBufferId !== expectedBufferId) {
        return { status: 'conflict', reason: 'The loop slot or its committed audio changed.' };
    }
    if (payload.kind === 'restore') {
        return restoreClearedPad(pad, payload);
    }
    return stageSlotEdit(slotId, undefined, () => {
        if (readPad(slotId) && hasActiveTrack(pad.trackId)) {
            padEffect(slotId, payload.kind === 'clear' ? clearLoopSlotContent(pad) : undefined);
        }
    });
}

export const handleEditLoopStationSlot = createHandler<'editLoopStationSlot'>({
    execute: ({ payload }, context) => {
        if (payload.kind === 'completeTake') {
            return completeTake(payload);
        }
        const refusal = refuseReplayWhileRecording(context?.replaysRecordedHistory);
        if (refusal) {
            return refusal;
        }
        if (payload.kind === 'create') {
            return createPad(payload.pad);
        }
        if (payload.kind === 'remove' && context?.replaysRecordedHistory && isPadGone(payload.slotId)) {
            // Reporting a write would make the history panel's Revert a new edit, which drops Redo.
            return { status: 'no-write' };
        }
        return editExistingPad(payload, context?.replaysRecordedHistory);
    },
    describe: describeSlotEdit,
    undoable: true,
    canReportConflict: true,
    previewExecution: 'unsupported-external',
    requiresAbortCompensation: false,
    batchExecution: 'singleton',
});
