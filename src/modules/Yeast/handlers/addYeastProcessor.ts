import { batchStoreUpdates } from '#/infra/store/createStore';
import { undoHistoryStore } from '#/modules/Command/stores';
import { markGrooveTemplateProjectWrite } from '#/modules/MIDI/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { type YeastProcessorSnapshot } from '../events/yeastAppActions';
import { type ProcessorType } from '../models/ProcessorCatalog';
import { createInitialYeastProcessorParams } from '../models/YeastProcessorInitialParams';
import { addYeastProcessor } from '../useCases/addYeastProcessor';
import { commitYeastDeviceRack } from '../useCases/commitYeastDeviceRack';
import { restoreYeastGrooveAssignments } from '../useCases/restoreYeastGrooveAssignments';

import {
    type AddressedRack,
    bindFreshRackDevice,
    findProcessor,
    findRackProcessor,
    isSameProcessorSnapshot,
    isSameSnapshot,
    resolveAddRack,
    withRackDevice,
} from './rackState';
import { isAddYeastProcessorSessionEntry } from './yeastSessionEntryValidators';

type AddPayload = {
    processorId: string;
    type: ProcessorType;
    name: string;
};

type AddAction = Extract<AppAction, { type: 'addYeastProcessor' }>;
type RemoveAction = Extract<AppAction, { type: 'removeYeastProcessor' }>;
type RecordedAdd = {
    readonly entryId: string;
    readonly action: AddAction;
    readonly inverseAction: RemoveAction;
    readonly snapshot: YeastProcessorSnapshot;
    readonly params: Readonly<Record<string, number>>;
    readonly expectedIndex: number;
    readonly isCurrent: () => boolean;
};

// Carries Command's live pending-entry capability across its describe/execute
// split. Neither action arguments nor the map grant replay authority on their
// own: each use rechecks the pending entry, its inverse and currentness.
const recordedAdds = new WeakMap<AddAction, RecordedAdd | null>();

function isCapturedInitialParams(type: ProcessorType, params: YeastProcessorSnapshot['params']): boolean {
    if (
        !params ||
        typeof params !== 'object' ||
        Array.isArray(params) ||
        Object.values(params).some((value) => !Number.isFinite(value))
    ) {
        return false;
    }
    if (Object.keys(params).length === 0) {
        return true;
    }
    return (
        type === 'arpeggiator' &&
        isSameProcessorSnapshot(
            { id: '', type, name: '', bypassed: false, params },
            { id: '', type, name: '', bypassed: false, params: createInitialYeastProcessorParams(type) }
        )
    );
}

function snapshotMatchesCreatedAdd(action: AddAction, snapshot: YeastProcessorSnapshot): boolean {
    return (
        snapshot.id === action.payload.processorId &&
        snapshot.type === action.payload.type &&
        snapshot.name === action.payload.name &&
        snapshot.bypassed === false &&
        isCapturedInitialParams(action.payload.type, snapshot.params)
    );
}

/** Whether the recorded remove takes back exactly what this add appends to the end of `rack`. */
function removeInvertsAdd(action: AddAction, inverseAction: RemoveAction, rack: AddressedRack): boolean {
    const { payload } = inverseAction;
    return (
        payload.processorId === action.payload.processorId &&
        payload.deviceId === action.payload.deviceId &&
        snapshotMatchesCreatedAdd(action, payload.expectedProcessor) &&
        Number.isSafeInteger(payload.expectedIndex) &&
        payload.expectedIndex === rack.state.processors.length
    );
}

/**
 * Whether `entry` is the pending redo that replays `action`. A replay is materialized into a clone, so the
 * entry's own redo object is never the dispatched one; the same arguments stand for it, and every caller
 * also holds the entry's inverse object, which Command never clones.
 */
function isRedoOf(entry: { readonly redoAction?: AppAction; readonly action: AppAction }, action: AddAction): boolean {
    return isSameSnapshot(entry.redoAction ?? entry.action, action);
}

function findRecordedAdd(action: AddAction, context: HandlerValidationContext | undefined): RecordedAdd | null {
    const recorded = context?.recordedRedo;
    const inverseAction = recorded?.inverseAction;
    if (!recorded?.isCurrent() || inverseAction?.type !== 'removeYeastProcessor') {
        return null;
    }
    const rack = resolveAddRack(action.payload, context);
    const snapshot = inverseAction.payload.expectedProcessor;
    const params = snapshot?.params;
    const entry = undoHistoryStore.value?.future.find(
        (candidate) =>
            candidate.kind === 'action' && isRedoOf(candidate, action) && candidate.inverseAction === inverseAction
    );
    if (!entry || !rack || !snapshot || !params || !removeInvertsAdd(action, inverseAction, rack)) {
        return null;
    }
    return {
        entryId: entry.id,
        action,
        inverseAction,
        snapshot: structuredClone(snapshot),
        params: structuredClone(params),
        expectedIndex: inverseAction.payload.expectedIndex,
        isCurrent: recorded.isCurrent,
    };
}

function recordedAddIsCurrent(capture: RecordedAdd, context?: HandlerValidationContext): boolean {
    const rack = resolveAddRack(capture.action.payload, context);
    return (
        (context?.undoEntryId === undefined || context.undoEntryId === capture.entryId) &&
        capture.isCurrent() &&
        undoHistoryStore.value?.future.some(
            (entry) =>
                entry.kind === 'action' &&
                entry.id === capture.entryId &&
                isRedoOf(entry, capture.action) &&
                entry.inverseAction === capture.inverseAction
        ) === true &&
        rack !== null &&
        rack.state.processors.length === capture.expectedIndex &&
        capture.inverseAction.payload.expectedIndex === capture.expectedIndex &&
        snapshotMatchesCreatedAdd(capture.action, capture.snapshot) &&
        isSameProcessorSnapshot(capture.inverseAction.payload.expectedProcessor, capture.snapshot)
    );
}

/**
 * What a fresh add appends, byte for byte: the use case writes
 * `payload.name` verbatim (this handler always supplies it), so the forward
 * `describe()` can name the processor its remove-inverse has to guard against
 * before anything is written. Deriving the name anywhere else — e.g. from the
 * catalog — would guard a name the write never landed and wedge the entry's
 * undo forever.
 */
function toCreatedSnapshot(payload: AddPayload): YeastProcessorSnapshot {
    return {
        id: payload.processorId,
        type: payload.type,
        name: payload.name,
        bypassed: false,
        params: createInitialYeastProcessorParams(payload.type),
    };
}

export const handleAddYeastProcessor = createHandler<'addYeastProcessor'>({
    // Conflicts on the restore leg when the processor is no longer absent (a
    // peer re-added it), and on a fresh add whose materialized id is already
    // taken. Proven by the `canReportConflict` registry honesty spec; undo
    // step-over (#2881) relies on it.
    canReportConflict: true,
    validate: (action, context) => {
        const rack = resolveAddRack(action.payload, context);
        if (!rack) {
            return false;
        }
        const capture = recordedAdds.get(action);
        if (recordedAdds.has(action) && (!capture || !recordedAddIsCurrent(capture, context))) {
            return false;
        }
        return !findProcessor(rack.state, action.payload.processorId);
    },
    execute: (action, context) => {
        const hasCapture = recordedAdds.has(action);
        const capture = recordedAdds.get(action);
        recordedAdds.delete(action);
        const rack = resolveAddRack(action.payload, context);
        if (!rack) {
            return { status: 'conflict' };
        }
        if (hasCapture && (!capture || !recordedAddIsCurrent(capture, context))) {
            return { status: 'conflict' };
        }
        // A replay of a pending redo that was not authenticated carries its entry id; a fresh add never does.
        if (
            !hasCapture &&
            context?.undoEntryId !== undefined &&
            undoHistoryStore.value?.future.some(
                (entry) => entry.kind === 'action' && entry.id === context.undoEntryId && isRedoOf(entry, action)
            )
        ) {
            return { status: 'conflict' };
        }
        if (findProcessor(rack.state, action.payload.processorId)) {
            return { status: 'conflict' };
        }
        const restore = action.payload.restore;
        if (restore) {
            // The guarded re-insert half of removeYeastProcessor's inverse. No
            // use case restores a processor, so this goes through the single
            // rack write path directly, which pushes the runtime projection
            // when the rack is the active one.
            // The forward removal also deleted the processor's groove
            // assignments; the captured ones ride the restore payload and are
            // re-bound in the same batch (#4124) — straight store writes, never
            // a nested undoable dispatch, which would double-record the undo.
            let grooveChanged = false;
            batchStoreUpdates(() => {
                const processors = [...rack.state.processors];
                const atIndex = Math.max(0, Math.min(restore.atIndex, processors.length));
                processors.splice(atIndex, 0, restore.processor);
                let reconciled: boolean;
                if (context?.executionMode === 'isolated-preview') {
                    reconciled = commitYeastDeviceRack(rack.deviceId, processors, { deferRuntime: true });
                } else {
                    reconciled = commitYeastDeviceRack(rack.deviceId, processors);
                }
                const restored = restoreYeastGrooveAssignments(restore.grooveAssignments ?? []);
                grooveChanged = reconciled || restored;
            });
            if (!grooveChanged) {
                return { status: 'written' };
            }
            return {
                status: 'written',
                afterCommit: markGrooveTemplateProjectWrite,
                afterAmbiguousCommit: markGrooveTemplateProjectWrite,
            };
        }
        const identity: {
            processorId: string;
            name: string;
            recordedInitialParams?: Readonly<Record<string, number>>;
            deferRuntime?: boolean;
        } = {
            processorId: action.payload.processorId,
            name: action.payload.name,
            recordedInitialParams: capture?.params,
        };
        if (context?.executionMode === 'isolated-preview') {
            identity.deferRuntime = true;
        }
        const grooveChanged = addYeastProcessor(rack.deviceId, action.payload.type, identity);
        if (!grooveChanged) {
            return { status: 'written' };
        }
        return {
            status: 'written',
            afterCommit: markGrooveTemplateProjectWrite,
            afterAmbiguousCommit: markGrooveTemplateProjectWrite,
        };
    },
    isNoop: (action) => {
        const restore = action.payload.restore;
        if (!restore) {
            return false;
        }
        const restored = findRackProcessor(resolveAddRack(action.payload), action.payload.processorId);
        return restored !== undefined && isSameProcessorSnapshot(restored, restore.processor);
    },
    describe: (action, context) => {
        recordedAdds.delete(action);
        const rack = resolveAddRack(action.payload, context);
        const restore = action.payload.restore;
        if (restore) {
            return {
                label: 'Restore Yeast processor',
                inverseAction: {
                    type: 'removeYeastProcessor',
                    payload: withRackDevice(
                        {
                            processorId: action.payload.processorId,
                            expectedProcessor: restore.processor,
                            expectedIndex: restore.atIndex,
                        },
                        rack
                    ),
                },
            };
        }
        const expectedIndex = rack?.state.processors.length ?? 0;
        if (context?.recordedRedo) {
            const capture = findRecordedAdd(action, context);
            recordedAdds.set(action, capture);
            return {
                label: 'Add Yeast processor',
                inverseAction: capture?.inverseAction ?? null,
            };
        }
        return {
            label: 'Add Yeast processor',
            inverseAction: {
                type: 'removeYeastProcessor',
                payload: withRackDevice(
                    {
                        processorId: action.payload.processorId,
                        expectedProcessor: toCreatedSnapshot(action.payload),
                        expectedIndex,
                    },
                    rack
                ),
            },
            redoAction: {
                type: 'addYeastProcessor',
                payload: withRackDevice(
                    {
                        processorId: action.payload.processorId,
                        type: action.payload.type,
                        name: action.payload.name,
                    },
                    rack
                ),
            },
        };
    },
    materializeCommandArguments: (action, context) => {
        bindFreshRackDevice(action.payload, context);
    },
    materializeCommandArgumentsAt: 'admission',
    validateSessionEntry: isAddYeastProcessorSessionEntry,
    undoable: true,
});
