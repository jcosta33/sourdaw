import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

import { type YeastProcessorSnapshot } from '../events/yeastAppActions';
import { createInitialYeastProcessorParams } from '../models/YeastProcessorInitialParams';

import { isSameProcessorSnapshot, isSameSnapshot, moveProcessorId } from './rackState';

type AddAction = Extract<AppAction, { type: 'addYeastProcessor' }>;
type RemoveAction = Extract<AppAction, { type: 'removeYeastProcessor' }>;
type ReorderAction = Extract<AppAction, { type: 'reorderYeastProcessor' }>;
type ArpAction = Extract<AppAction, { type: 'setYeastArpPattern' }>;
type BypassAction = Extract<AppAction, { type: 'setYeastProcessorBypass' }>;
type ParamAction = Extract<AppAction, { type: 'setYeastProcessorParam' }>;

type RestoreDetails = NonNullable<AddAction['payload']['restore']>;

function matchesForwardDevice(forward: { readonly deviceId?: string }, leg: { readonly deviceId?: string }): boolean {
    return forward.deviceId === undefined || leg.deviceId === forward.deviceId;
}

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

function matchesRestoreInverse(action: AddAction, inverse: RemoveAction, restore: RestoreDetails): boolean {
    return (
        matchesForwardDevice(action.payload, inverse.payload) &&
        inverse.payload.processorId === action.payload.processorId &&
        valuesEqual(inverse.payload.expectedProcessor, restore.processor) &&
        inverse.payload.expectedIndex === restore.atIndex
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
    return matchesRestoreInverse(action, inverseAction, restore);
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

function isCreatedRedoPayload(action: AddAction, redo: AddAction['payload']): boolean {
    return (
        matchesForwardDevice(action.payload, redo) &&
        redo.processorId === action.payload.processorId &&
        redo.type === action.payload.type &&
        redo.name === action.payload.name &&
        redo.restore === undefined
    );
}

function isFreshAddEntry(action: AddAction, inverseAction: AppAction | null, redoAction: AppAction): boolean {
    if (inverseAction?.type !== 'removeYeastProcessor' || redoAction.type !== 'addYeastProcessor') {
        return false;
    }
    return (
        inverseAction.payload.deviceId === redoAction.payload.deviceId &&
        matchesCreatedRemove(action, inverseAction) &&
        isCreatedRedoPayload(action, redoAction.payload)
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

function matchesRemoveRedo(forward: RemoveAction['payload'], redo: RemoveAction['payload']): boolean {
    return (
        matchesForwardDevice(forward, redo) &&
        redo.processorId === forward.processorId &&
        redo.expectedIndex === forward.expectedIndex &&
        valuesEqual(redo.expectedProcessor, forward.expectedProcessor)
    );
}

function matchesRemoveInverse(
    forward: RemoveAction['payload'],
    inverse: AddAction['payload'],
    redo: RemoveAction['payload']
): boolean {
    const restore = inverse.restore;
    if (!restore) {
        return false;
    }
    return (
        inverse.deviceId === redo.deviceId &&
        inverse.processorId === forward.processorId &&
        restore.processor.id === forward.processorId &&
        inverse.type === restore.processor.type &&
        inverse.name === restore.processor.name &&
        restore.atIndex === forward.expectedIndex
    );
}

export function isRemoveYeastProcessorSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'removeYeastProcessor' || redoAction?.type !== 'removeYeastProcessor') {
        return false;
    }
    if (!matchesRemoveRedo(action.payload, redoAction.payload)) {
        return false;
    }
    if (inverseAction === null) {
        return true;
    }
    if (inverseAction.type !== 'addYeastProcessor') {
        return false;
    }
    return matchesRemoveInverse(action.payload, inverseAction.payload, redoAction.payload);
}

function matchesReorderRedo(forward: ReorderAction['payload'], redo: ReorderAction['payload']): boolean {
    return (
        matchesForwardDevice(forward, redo) &&
        redo.processorId === forward.processorId &&
        redo.toIndex === forward.toIndex
    );
}

function isUnmovedReorder(fromIndex: number, toIndex: number): boolean {
    return fromIndex < 0 || fromIndex === toIndex;
}

function matchesReorderInverse(
    forward: ReorderAction['payload'],
    inverse: ReorderAction['payload'],
    redo: ReorderAction['payload'],
    fromIndex: number
): boolean {
    return (
        inverse.deviceId === redo.deviceId &&
        inverse.processorId === forward.processorId &&
        inverse.toIndex === fromIndex &&
        valuesEqual(inverse.expectedOrder, moveProcessorId(redo.expectedOrder, forward.processorId, forward.toIndex))
    );
}

export function isReorderYeastProcessorSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'reorderYeastProcessor' || redoAction?.type !== 'reorderYeastProcessor') {
        return false;
    }
    const forward = action.payload;
    const redo = redoAction.payload;
    if (!matchesReorderRedo(forward, redo)) {
        return false;
    }
    const fromIndex = redo.expectedOrder.indexOf(forward.processorId);
    if (inverseAction === null) {
        return isUnmovedReorder(fromIndex, forward.toIndex);
    }
    if (inverseAction.type !== 'reorderYeastProcessor' || isUnmovedReorder(fromIndex, forward.toIndex)) {
        return false;
    }
    return matchesReorderInverse(forward, inverseAction.payload, redo, fromIndex);
}

function matchesArpRedo(forward: ArpAction['payload'], redo: ArpAction['payload']): boolean {
    return (
        matchesForwardDevice(forward, redo) &&
        redo.processorId === forward.processorId &&
        isSameSnapshot(redo.steps, forward.steps)
    );
}

function matchesArpInverse(
    forward: ArpAction['payload'],
    inverse: ArpAction['payload'],
    redo: ArpAction['payload']
): boolean {
    const previousSteps = redo.expectedSteps;
    if (previousSteps === undefined) {
        return false;
    }
    return (
        inverse.deviceId === redo.deviceId &&
        inverse.processorId === forward.processorId &&
        inverse.expectedSteps !== undefined &&
        isSameSnapshot(inverse.steps, previousSteps) &&
        isSameSnapshot(inverse.expectedSteps, forward.steps)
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
    if (previousSteps === undefined || !matchesArpRedo(forward, redo)) {
        return false;
    }
    if (inverseAction === null) {
        return isSameSnapshot(previousSteps, forward.steps);
    }
    if (inverseAction.type !== 'setYeastArpPattern' || isSameSnapshot(previousSteps, forward.steps)) {
        return false;
    }
    return matchesArpInverse(forward, inverseAction.payload, redo);
}

function matchesBypassLegs(
    forward: BypassAction['payload'],
    inverse: BypassAction['payload'],
    redo: BypassAction['payload']
): boolean {
    return (
        matchesForwardDevice(forward, redo) &&
        inverse.deviceId === redo.deviceId &&
        inverse.processorId === forward.processorId &&
        redo.processorId === forward.processorId &&
        inverse.expectedBypassed === forward.bypassed &&
        redo.bypassed === forward.bypassed &&
        inverse.bypassed === redo.expectedBypassed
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
    return matchesBypassLegs(action.payload, inverseAction.payload, redoAction.payload);
}

function matchesParamLegTarget(forward: ParamAction['payload'], leg: ParamAction['payload']): boolean {
    return (
        matchesForwardDevice(forward, leg) && leg.processorId === forward.processorId && leg.paramId === forward.paramId
    );
}

function matchesParamRedo(forward: ParamAction['payload'], redo: ParamAction['payload']): boolean {
    return (
        matchesParamLegTarget(forward, redo) &&
        redo.value === forward.value &&
        redo.expectedValue !== undefined &&
        redo.expectedValuePresent === undefined &&
        redo.deleteParameter === undefined
    );
}

function matchesParamInverse(
    forward: ParamAction['payload'],
    inverse: ParamAction['payload'],
    redo: ParamAction['payload']
): boolean {
    const previousValue = redo.expectedValue;
    if (previousValue === undefined) {
        return false;
    }
    return (
        inverse.deviceId === redo.deviceId &&
        inverse.processorId === forward.processorId &&
        inverse.paramId === forward.paramId &&
        inverse.expectedValue === forward.value &&
        inverse.value === previousValue &&
        inverse.expectedValuePresent === undefined &&
        inverse.deleteParameter === undefined
    );
}

function isLegacySetParamEntry(
    action: ParamAction,
    inverseAction: AppAction | null,
    redoAction: AppAction | undefined
): boolean {
    if (redoAction === undefined) {
        return inverseAction === null;
    }
    if (redoAction.type !== 'setYeastProcessorParam') {
        return false;
    }
    const forward = action.payload;
    const redo = redoAction.payload;
    if (!matchesParamRedo(forward, redo)) {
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
    return matchesParamInverse(forward, inverseAction.payload, redo);
}

function matchesGuardedParamRedo(forward: ParamAction['payload'], redo: ParamAction['payload']): boolean {
    const wasPresent = redo.expectedValuePresent;
    if (typeof wasPresent !== 'boolean' || !matchesParamLegTarget(forward, redo) || redo.value !== forward.value) {
        return false;
    }
    if (wasPresent !== (redo.expectedValue !== undefined)) {
        return false;
    }
    if (forward.deleteParameter === true) {
        return redo.deleteParameter === true;
    }
    return redo.deleteParameter === undefined;
}

function matchesGuardedAbsentInverse(
    forward: ParamAction['payload'],
    inverseAction: AppAction | null,
    redo: ParamAction['payload']
): boolean {
    if (forward.deleteParameter === true) {
        return inverseAction === null;
    }
    if (inverseAction?.type !== 'setYeastProcessorParam') {
        return false;
    }
    const inverse = inverseAction.payload;
    return (
        inverse.deviceId === redo.deviceId &&
        inverse.processorId === forward.processorId &&
        inverse.paramId === forward.paramId &&
        inverse.value === forward.value &&
        inverse.expectedValue === forward.value &&
        inverse.expectedValuePresent === true &&
        inverse.deleteParameter === true
    );
}

function matchesGuardedDeleteInverse(
    forward: ParamAction['payload'],
    inverseAction: AppAction | null,
    redo: ParamAction['payload']
): boolean {
    const previousValue = redo.expectedValue;
    if (previousValue === undefined || inverseAction?.type !== 'setYeastProcessorParam') {
        return false;
    }
    const inverse = inverseAction.payload;
    return (
        inverse.deviceId === redo.deviceId &&
        inverse.processorId === forward.processorId &&
        inverse.paramId === forward.paramId &&
        inverse.value === previousValue &&
        inverse.expectedValue === undefined &&
        inverse.expectedValuePresent === false &&
        inverse.deleteParameter === undefined
    );
}

function matchesGuardedOverwriteInverse(
    forward: ParamAction['payload'],
    inverseAction: AppAction | null,
    redo: ParamAction['payload']
): boolean {
    const previousValue = redo.expectedValue;
    if (previousValue === undefined) {
        return false;
    }
    if (previousValue === forward.value) {
        return inverseAction === null;
    }
    if (inverseAction?.type !== 'setYeastProcessorParam') {
        return false;
    }
    const inverse = inverseAction.payload;
    return (
        inverse.deviceId === redo.deviceId &&
        inverse.processorId === forward.processorId &&
        inverse.paramId === forward.paramId &&
        inverse.value === previousValue &&
        inverse.expectedValue === forward.value &&
        inverse.expectedValuePresent === true &&
        inverse.deleteParameter === undefined
    );
}

function isGuardedSetParamEntry(
    action: ParamAction,
    inverseAction: AppAction | null,
    redoAction: AppAction | undefined
): boolean {
    if (redoAction?.type !== 'setYeastProcessorParam') {
        return false;
    }
    const forward = action.payload;
    const redo = redoAction.payload;
    if (!matchesGuardedParamRedo(forward, redo)) {
        return false;
    }
    if (redo.expectedValuePresent !== true) {
        return matchesGuardedAbsentInverse(forward, inverseAction, redo);
    }
    if (forward.deleteParameter === true) {
        return matchesGuardedDeleteInverse(forward, inverseAction, redo);
    }
    return matchesGuardedOverwriteInverse(forward, inverseAction, redo);
}

export function isSetYeastProcessorParamSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'setYeastProcessorParam') {
        return false;
    }
    if (action.payload.expectedValuePresent !== undefined) {
        return isGuardedSetParamEntry(action, inverseAction, redoAction);
    }
    return isLegacySetParamEntry(action, inverseAction, redoAction);
}
