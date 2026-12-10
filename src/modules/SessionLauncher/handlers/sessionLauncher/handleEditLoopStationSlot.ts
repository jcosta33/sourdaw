import { getAllTracks } from '#/modules/Arrangement/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerDescribeResult, type HandlerExecutionResult } from '#/utils/handlerContract';
import { jsonValuesEqual } from '#/utils/jsonSemanticEquality';
import { isCommittedLoopSlot, type CommittedLoopSlot } from '#/utils/loopStationProjectData';

import { committedLoopStationStore } from '../../stores/committedLoopStationStore';
import { loopStationProjectRevisionStore } from '../../stores/loopStationProjectRevisionStore';
import { loopStationStore, type LoopSlot } from '../../stores/loopStationStore';
import { loopStationTakePublications } from '../../stores/loopStationTakePublications';
import { clearLoopSlotContent } from '../../useCases/loopStation/clearLoopSlotContent';
import { createEmptyLoopSlot } from '../../useCases/loopStation/createEmptyLoopSlot';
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
    const changed = !jsonValuesEqual(readCommitted(slotId), replacement);
    if (changed) {
        replaceCommittedLoopSlot(slotId, replacement);
    }
    let published = false;
    const reconcile = () => {
        if (
            published ||
            root !== captureProjectRootIdentity() ||
            !jsonValuesEqual(readCommitted(slotId), replacement)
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

function describeSlotEdit({ payload }: Action): HandlerDescribeResult {
    switch (payload.kind) {
        case 'completeTake':
            return { label: 'Commit loop take' };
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
            return {
                label: 'Remove loop slot',
                ...(current
                    ? {
                          inverseAction: {
                              type: 'editLoopStationSlot',
                              payload: { kind: 'create', pad: toPad(current) },
                          } satisfies Action,
                      }
                    : {}),
            };
        }
        case 'clear': {
            const current = readCommitted(payload.slotId);
            return {
                label: 'Clear loop slot',
                ...(current
                    ? {
                          inverseAction: {
                              type: 'editLoopStationSlot',
                              payload: { kind: 'restore', pad: toPad(current), committed: current },
                          } satisfies Action,
                      }
                    : {}),
            };
        }
        case 'restore':
            return {
                label: 'Restore loop slot',
                inverseAction: {
                    type: 'editLoopStationSlot',
                    payload: {
                        kind: 'clear',
                        slotId: payload.pad.id,
                        expectedBufferId: payload.committed.audioBufferId,
                    },
                } satisfies Action,
            };
    }
    throw new Error('Unknown loop slot edit.');
}

export const handleEditLoopStationSlot = createHandler<'editLoopStationSlot'>({
    execute: ({ payload }, context) => {
        if (payload.kind === 'completeTake') {
            return completeTake(payload);
        }
        if (payload.kind === 'create') {
            const { pad } = payload;
            if (!canAddPad(pad)) {
                return { status: 'conflict', reason: 'The loop slot already exists or its track changed.' };
            }
            return stageSlotEdit(pad.id, undefined, () => {
                if (canAddPad(pad)) {
                    padEffect(pad.id, createEmptyLoopSlot(pad));
                }
            });
        }

        if ((payload.kind === 'restore' || payload.kind === 'remove') && !context?.replaysRecordedHistory) {
            return { status: 'conflict', reason: 'This loop slot edit belongs to project history.' };
        }

        const slotId = payload.kind === 'restore' ? payload.pad.id : payload.slotId;
        const pad = readPad(slotId);
        const committed = readCommitted(slotId);
        if (
            !pad ||
            !hasActiveTrack(pad.trackId) ||
            (payload.kind !== 'remove' && committed?.audioBufferId !== payload.expectedBufferId)
        ) {
            return { status: 'conflict', reason: 'The loop slot or its committed audio changed.' };
        }
        if (payload.kind === 'restore') {
            if (
                !samePad(payload.pad, pad) ||
                !isCommittedLoopSlot(payload.committed) ||
                !samePad(payload.committed, pad)
            ) {
                return { status: 'conflict', reason: 'The saved loop does not belong to this slot.' };
            }
            return stageSlotEdit(slotId, payload.committed, projectCommittedLoopSlots);
        }
        return stageSlotEdit(slotId, undefined, () => {
            if (readPad(slotId) && hasActiveTrack(pad.trackId)) {
                padEffect(slotId, payload.kind === 'clear' ? clearLoopSlotContent(pad) : undefined);
            }
        });
    },
    describe: describeSlotEdit,
    undoable: true,
    canReportConflict: true,
    requiresAbortCompensation: false,
    batchExecution: 'singleton',
});
