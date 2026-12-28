import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

import { type YeastProcessorSnapshot } from '../events/yeastAppActions';
import { createInitialYeastProcessorParams } from '../models/YeastProcessorInitialParams';

import { isSameProcessorSnapshot, isSameSnapshot, moveProcessorId } from './rackState';

type AddAction = Extract<AppAction, { type: 'addYeastProcessor' }>;
type RemoveAction = Extract<AppAction, { type: 'removeYeastProcessor' }>;

function hasInitialParams(type: YeastProcessorSnapshot['type'], snapshot: YeastProcessorSnapshot): boolean {
    const { params } = snapshot;
    if (!params) {
        return false;
    }
    if (Object.values(params).some((value) => !Number.isFinite(value))) {
        return false;
    }
    if (Object.keys(params).length === 0) {
        return true;
    }
    if (type !== 'arpeggiator') {
        return false;
    }
    return isSameProcessorSnapshot(
        { id: '', type, name: '', bypassed: false, params },
        { id: '', type, name: '', bypassed: false, params: createInitialYeastProcessorParams(type) }
    );
}

function matchesCreatedSnapshot(action: AddAction, snapshot: YeastProcessorSnapshot): boolean {
    return (
        snapshot.id === action.payload.processorId &&
        snapshot.type === action.payload.type &&
        snapshot.name === action.payload.name &&
        snapshot.bypassed === false &&
        hasInitialParams(action.payload.type, snapshot)
    );
}

function matchesCreatedRemove(action: AddAction, inverse: RemoveAction): boolean {
    return (
        inverse.payload.processorId === action.payload.processorId &&
        matchesCreatedSnapshot(action, inverse.payload.expectedProcessor) &&
        Number.isSafeInteger(inverse.payload.expectedIndex) &&
        inverse.payload.expectedIndex >= 0
    );
}

function isRestoreAddEntry(
    action: AddAction,
    inverseAction: AppAction | null,
    redoAction: AppAction | undefined
): boolean {
    const restore = action.payload.restore;
    if (!restore || redoAction !== undefined || inverseAction?.type !== 'removeYeastProcessor') {
        return false;
    }
    return (
        inverseAction.payload.processorId === action.payload.processorId &&
        valuesEqual(inverseAction.payload.expectedProcessor, restore.processor) &&
        inverseAction.payload.expectedIndex === restore.atIndex
    );
}

function isRecordedRedoAddEntry(action: AddAction, inverseAction: AppAction | null): boolean {
    if (inverseAction === null) {
        return true;
    }
    if (inverseAction.type !== 'removeYeastProcessor') {
        return false;
    }
    return inverseAction.payload.deviceId === action.payload.deviceId && matchesCreatedRemove(action, inverseAction);
}

function isFreshAddEntry(action: AddAction, inverseAction: AppAction | null, redoAction: AppAction): boolean {
    if (inverseAction?.type !== 'removeYeastProcessor' || redoAction.type !== 'addYeastProcessor') {
        return false;
    }
    const expectedCreated: YeastProcessorSnapshot = {
        id: action.payload.processorId,
        type: action.payload.type,
        name: action.payload.name,
        bypassed: false,
        params: createInitialYeastProcessorParams(action.payload.type),
    };
    const inverse = inverseAction.payload;
    const redo = redoAction.payload;
    return (
        inverse.processorId === action.payload.processorId &&
        inverse.deviceId === redo.deviceId &&
        isSameProcessorSnapshot(inverse.expectedProcessor, expectedCreated) &&
        Number.isSafeInteger(inverse.expectedIndex) &&
        inverse.expectedIndex >= 0 &&
        redo.processorId === action.payload.processorId &&
        redo.type === action.payload.type &&
        redo.name === action.payload.name &&
        redo.restore === undefined
    );
}

export function isAddYeastProcessorSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'addYeastProcessor') {
        return false;
    }
    if (action.payload.restore) {
        return isRestoreAddEntry(action, inverseAction, redoAction);
    }
    if (redoAction === undefined) {
        return isRecordedRedoAddEntry(action, inverseAction);
    }
    return isFreshAddEntry(action, inverseAction, redoAction);
}

export function isRemoveYeastProcessorSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'removeYeastProcessor' || redoAction?.type !== 'removeYeastProcessor') {
        return false;
    }
    const forward = action.payload;
    const redo = redoAction.payload;
    if (
        redo.processorId !== forward.processorId ||
        redo.expectedIndex !== forward.expectedIndex ||
        !valuesEqual(redo.expectedProcessor, forward.expectedProcessor)
    ) {
        return false;
    }
    if (inverseAction === null) {
        return true;
    }
    if (inverseAction.type !== 'addYeastProcessor') {
        return false;
    }
    const inverse = inverseAction.payload;
    const restore = inverse.restore;
    if (!restore) {
        return false;
    }
    return (
        inverse.processorId === forward.processorId &&
        restore.processor.id === forward.processorId &&
        inverse.type === restore.processor.type &&
        inverse.name === restore.processor.name &&
        restore.atIndex === forward.expectedIndex &&
        inverse.deviceId === redo.deviceId
    );
}

export function isReorderYeastProcessorSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'reorderYeastProcessor' || redoAction?.type !== 'reorderYeastProcessor') {
        return false;
    }
    const forward = action.payload;
    const redo = redoAction.payload;
    if (redo.processorId !== forward.processorId || redo.toIndex !== forward.toIndex) {
        return false;
    }
    const currentOrder = redo.expectedOrder;
    const fromIndex = currentOrder.indexOf(forward.processorId);
    if (inverseAction === null) {
        return fromIndex < 0 || fromIndex === forward.toIndex;
    }
    if (inverseAction.type !== 'reorderYeastProcessor' || fromIndex < 0 || fromIndex === forward.toIndex) {
        return false;
    }
    const inverse = inverseAction.payload;
    return (
        inverse.processorId === forward.processorId &&
        inverse.toIndex === fromIndex &&
        valuesEqual(inverse.expectedOrder, moveProcessorId(currentOrder, forward.processorId, forward.toIndex)) &&
        inverse.deviceId === redo.deviceId
    );
}

export function isSetYeastArpPatternSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'setYeastArpPattern' || redoAction?.type !== 'setYeastArpPattern') {
        return false;
    }
    const forward = action.payload;
    const redo = redoAction.payload;
    const previousSteps = redo.expectedSteps;
    if (previousSteps === undefined) {
        return false;
    }
    if (redo.processorId !== forward.processorId || !isSameSnapshot(redo.steps, forward.steps)) {
        return false;
    }
    if (inverseAction === null) {
        return isSameSnapshot(previousSteps, forward.steps);
    }
    if (inverseAction.type !== 'setYeastArpPattern' || isSameSnapshot(previousSteps, forward.steps)) {
        return false;
    }
    const inverse = inverseAction.payload;
    return (
        inverse.processorId === forward.processorId &&
        inverse.deviceId === redo.deviceId &&
        inverse.expectedSteps !== undefined &&
        isSameSnapshot(inverse.steps, previousSteps) &&
        isSameSnapshot(inverse.expectedSteps, forward.steps)
    );
}

export function isSetYeastProcessorBypassSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (
        action.type !== 'setYeastProcessorBypass' ||
        inverseAction?.type !== 'setYeastProcessorBypass' ||
        redoAction?.type !== 'setYeastProcessorBypass'
    ) {
        return false;
    }
    const forward = action.payload;
    const inverse = inverseAction.payload;
    const redo = redoAction.payload;
    return (
        inverse.processorId === forward.processorId &&
        redo.processorId === forward.processorId &&
        inverse.expectedBypassed === forward.bypassed &&
        redo.bypassed === forward.bypassed &&
        inverse.bypassed === redo.expectedBypassed &&
        inverse.deviceId === redo.deviceId
    );
}

export function isSetYeastProcessorParamSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'setYeastProcessorParam') {
        return false;
    }
    if (redoAction === undefined) {
        return inverseAction === null;
    }
    if (redoAction.type !== 'setYeastProcessorParam') {
        return false;
    }
    const forward = action.payload;
    const redo = redoAction.payload;
    if (redo.processorId !== forward.processorId || redo.paramId !== forward.paramId || redo.value !== forward.value) {
        return false;
    }
    const previousValue = redo.expectedValue;
    if (previousValue === undefined) {
        return false;
    }
    if (inverseAction === null) {
        return previousValue === forward.value;
    }
    if (inverseAction.type !== 'setYeastProcessorParam' || previousValue === forward.value) {
        return false;
    }
    const inverse = inverseAction.payload;
    return (
        inverse.processorId === forward.processorId &&
        inverse.paramId === forward.paramId &&
        inverse.expectedValue === forward.value &&
        inverse.value === previousValue &&
        inverse.deviceId === redo.deviceId
    );
}
