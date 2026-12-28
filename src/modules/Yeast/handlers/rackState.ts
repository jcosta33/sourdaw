import {
    type AppAction,
    type HandlerMaterializationContext,
    type HandlerNoopContext,
    type HandlerValidationContext,
} from '#/utils/handlerContract';
import { jsonValuesEqual } from '#/utils/jsonSemanticEquality';

import { type YeastProcessorSnapshot } from '../events/yeastAppActions';
import { isProcessorScalarWriteEffective } from '../models/ProcessorScalarControls';
import { namingYeastDevice } from '../models/YeastDeviceAddress';
import {
    getActiveYeastDeviceId,
    LEGACY_SHARED_RACK_DEVICE_ID,
    readAllYeastRackEntries,
    yeastDeviceIdsInProjectOrder,
    type YeastProcessorInfo,
    type YeastState,
} from '../stores/yeastStore';
import { readYeastDeviceRack } from '../useCases/readYeastDeviceRack';

/** The rack an action edits and the device it belongs to; `deviceId` is `null` for the store's
 *  rack while the project holds no Yeast device. */
export type AddressedRack = {
    readonly deviceId: string | null;
    readonly state: YeastState;
};

type ProcessorAddress = {
    readonly deviceId?: string;
    readonly processorId: string;
};

type AddAddress = ProcessorAddress & { readonly restore?: unknown };

function readRackOf(deviceId: string | null): AddressedRack | null {
    const state = readYeastDeviceRack(deviceId);
    return state ? { deviceId, state } : null;
}

/** Every Yeast device's rack in project order; none while the project holds no Yeast device. */
function projectRacks(): AddressedRack[] {
    return yeastDeviceIdsInProjectOrder()
        .map(readRackOf)
        .filter((rack): rack is AddressedRack => rack !== null);
}

function onlyRack(racks: readonly AddressedRack[]): AddressedRack | null {
    return racks.length === 1 ? (racks[0] ?? null) : null;
}

/** The stored racks of devices no longer in the project, which a deleted device leaves behind. */
function leftoverRacks(): { deviceId: string; state: YeastState }[] {
    const projectDeviceIds = new Set(yeastDeviceIdsInProjectOrder());
    return readAllYeastRackEntries().filter((entry) => !projectDeviceIds.has(entry.deviceId));
}

/**
 * Whether a deleted device's rack is still stored. Recorded history naming no device may have been
 * made on that rack, whether or not it holds the processor now, so it cannot be applied to a
 * project rack. The parked legacy rack is adopted by the project's first device, so it is not
 * another device's.
 */
function holdsOtherDeviceLeftover(): boolean {
    return leftoverRacks().some((entry) => entry.deviceId !== LEGACY_SHARED_RACK_DEVICE_ID);
}

function holdsProcessor(rack: AddressedRack | null, processorId: string): rack is AddressedRack {
    return rack !== null && findProcessor(rack.state, processorId) !== undefined;
}

/**
 * Actions that rewrite the rack a Yeast edit targets without naming a processor: a project swap, replayed
 * history, and the actions that change which track or device the active rack resolves to. No projection plans
 * their effect, so a Yeast edit never shares a batch with one, and a device-less action after one cannot know
 * which device it targets.
 */
export const RACK_WIDE_ACTION_TYPES: ReadonlySet<AppAction['type']> = new Set<AppAction['type']>([
    'newProject',
    'loadPreset',
    'restoreProjectVersion',
    'repairProjectData',
    'importDawProject',
    'removeAllTracks',
    'restoreTracks',
    'undo',
    'redo',
    'playMacro',
    'selectTrack',
    'addTrack',
    'removeTrack',
    'restoreTrack',
    'duplicateTrack',
    'discardCreatedTrack',
    'addDevice',
    'removeDevice',
    'restoreDevice',
    'reorderDevices',
]);

/** The slice of a handler context that tells a replay of recorded history from a fresh request. */
type ReplayContext = Pick<HandlerValidationContext, 'replaysRecordedHistory' | 'recordedRedo'>;

/** Replay context plus optional batch position so device-less actions refuse an earlier rack-wide step. */
type RackResolutionContext = ReplayContext & Partial<Pick<HandlerValidationContext, 'actions' | 'actionIndex'>>;

function hasEarlierRackWideAction(context: RackResolutionContext | undefined): boolean {
    if (!context?.actions || context.actionIndex === undefined || context.actions.length < 2) {
        return false;
    }
    return context.actions.slice(0, context.actionIndex).some((other) => RACK_WIDE_ACTION_TYPES.has(other.type));
}

/** Whether the command replays recorded history (undo, redo, revert) rather than running a fresh request. */
export function replaysRecordedHistory(context: ReplayContext | undefined): boolean {
    return context?.replaysRecordedHistory === true || context?.recordedRedo !== undefined;
}

/**
 * The rack recorded history naming no device edits: the project's single rack, provided it holds the
 * processor, and no deleted device's rack is still stored. An action naming no device was recorded before
 * edits named their device, so such history cannot prove which device it came from once the project
 * holds several racks. Racks duplicated before #7982 share processor ids, a deleted device's
 * leftover rack may be the one that edit was made on, and the rack that edit was made on may have
 * lost the processor since. With several project racks, any stored leftover rack of another
 * device (whether or not it holds the processor), or a rack without the processor, such history
 * resolves to no rack, which the handlers refuse as a conflict, rather than to the active rack or
 * to another project rack. With no Yeast device in the project there is no such rack, so it
 * resolves to none rather than to the store's device-less rack.
 *
 * `isNoop` reads this rule for a replay, and when it is given no context, so a legacy undo is never
 * consumed as already done. A fresh dispatch's `isNoop` reads the fresh rule instead
 * ({@link resolveNoopProcessorRack}), so a fresh edit that changes nothing is skipped, never written.
 */
export function resolveRecordedProcessorRack(payload: ProcessorAddress): AddressedRack | null {
    if (payload.deviceId !== undefined) {
        return readRackOf(payload.deviceId);
    }
    if (holdsOtherDeviceLeftover()) {
        return null;
    }
    const rack = onlyRack(projectRacks());
    return holdsProcessor(rack, payload.processorId) ? rack : null;
}

/**
 * The rack a processor-addressed action edits: the device it names. An action naming none follows one of two rules:
 * - Replaying recorded history (`context.replaysRecordedHistory` or `recordedRedo`) follows
 *   {@link resolveRecordedProcessorRack}'s strict rule.
 * - Any other action is a fresh request, and edits the active project rack, as a fresh add does,
 *   provided that rack holds the processor. A pinned device whose track was deleted is not a project
 *   rack, and a stored leftover rack of a deleted device does not matter.
 *
 * Validation and execution read the same context, so they resolve the same rack.
 */
export function resolveProcessorRack(
    payload: ProcessorAddress,
    context: RackResolutionContext | undefined
): AddressedRack | null {
    if (payload.deviceId !== undefined || replaysRecordedHistory(context)) {
        return resolveRecordedProcessorRack(payload);
    }
    if (hasEarlierRackWideAction(context)) {
        return null;
    }
    const rack = readActiveProjectRack();
    return holdsProcessor(rack, payload.processorId) ? rack : null;
}

/**
 * Names the active project device on a fresh rack action that names none, once, when it is dispatched. Every
 * later read (describe, isNoop, execute) then takes the named path, so the edit, its inverse and its redo
 * cannot land on different racks when the active device moves in between. Undo, redo, revert and grouped
 * replay always carry a history identity or a bound redo, and keep the strict recorded rule. With no active
 * project device the payload stays device-less, so the existing refusals still apply.
 */
export function bindFreshRackDevice(
    payload: { deviceId?: string; restore?: unknown },
    context: HandlerMaterializationContext | undefined
): void {
    const replaysHistory = context?.undoEntryId !== undefined || context?.recordedRedo !== undefined;
    if (
        payload.deviceId !== undefined ||
        payload.restore !== undefined ||
        replaysHistory ||
        context?.hasCommandEnvelope === true
    ) {
        return;
    }
    const activeDeviceId = readActiveProjectRack()?.deviceId;
    if (activeDeviceId !== null && activeDeviceId !== undefined) {
        payload.deviceId = activeDeviceId;
    }
}

/**
 * The rack a handler's `describe` reads. A revert replays recorded history, but `describe` receives no replay
 * context there, and the fresh and recorded rules agree whenever the recorded one resolves, so a fresh
 * resolution that finds no rack falls back to it. `validate` and `execute` keep {@link resolveProcessorRack}.
 */
export function resolveDescribedProcessorRack(
    payload: ProcessorAddress,
    context: RackResolutionContext | undefined
): AddressedRack | null {
    if (payload.deviceId === undefined && !replaysRecordedHistory(context) && hasEarlierRackWideAction(context)) {
        return null;
    }
    return resolveProcessorRack(payload, context) ?? resolveRecordedProcessorRack(payload);
}

/**
 * The rack `isNoop` judges. Command passes the dispatch's replay flag, so a fresh dispatch is judged on
 * the rack it will edit and a batch skips an unchanged step. Without a context nothing says the
 * dispatch is fresh, so it reads the strict recorded rule and a legacy undo is never consumed as done.
 */
export function resolveNoopProcessorRack(
    payload: ProcessorAddress,
    context: HandlerNoopContext | undefined
): AddressedRack | null {
    if (context === undefined) {
        return resolveRecordedProcessorRack(payload);
    }
    if (payload.deviceId === undefined && !replaysRecordedHistory(context)) {
        // A fresh device-less request targets the active rack whether or not it still holds the processor,
        // so a remove of a processor already gone is a no-op there, as it is for a named device.
        return readActiveProjectRack();
    }
    return resolveProcessorRack(payload, context);
}

/** A remove's restore leg, or an add replayed by undo or redo, rather than a fresh add. */
function replaysRecordedAdd(payload: AddAddress, context: ReplayContext | undefined): boolean {
    return payload.restore !== undefined || replaysRecordedHistory(context);
}

/** The active device's rack, only while that device is in the project: a pinned device whose track was deleted is not. */
function readActiveProjectRack(): AddressedRack | null {
    const activeDeviceId = getActiveYeastDeviceId();
    if (activeDeviceId === null || !yeastDeviceIdsInProjectOrder().includes(activeDeviceId)) {
        return null;
    }
    return readRackOf(activeDeviceId);
}

/**
 * The rack an add edits: the device it names; else, for a fresh add, the active device, provided it is
 * a Yeast device of the project (a pinned device whose track was deleted, or none, leaves nowhere
 * to write); else, for recorded history naming no device, the project's only rack while no rack
 * holds the processor. With several racks, with no Yeast device, or with a deleted device's rack
 * still stored, such history cannot prove which device it came from, so it resolves to no rack.
 */
export function resolveAddRack(payload: AddAddress, context?: RackResolutionContext): AddressedRack | null {
    if (payload.deviceId !== undefined) {
        return readRackOf(payload.deviceId);
    }
    if (!replaysRecordedAdd(payload, context)) {
        if (hasEarlierRackWideAction(context)) {
            return null;
        }
        return readActiveProjectRack();
    }
    if (projectRacks().some((rack) => findProcessor(rack.state, payload.processorId))) {
        return null;
    }
    if (holdsOtherDeviceLeftover()) {
        return null;
    }
    return onlyRack(projectRacks());
}

/** `payload` bound to the device its rack resolved to; with no device to name it stays unbound. */
export function withRackDevice<Payload extends object>(
    payload: Payload,
    rack: AddressedRack | null
): Payload & { deviceId?: string } {
    return namingYeastDevice(payload, rack?.deviceId ?? null);
}

type RackActionType =
    | 'addYeastProcessor'
    | 'removeYeastProcessor'
    | 'reorderYeastProcessor'
    | 'setYeastArpPattern'
    | 'setYeastProcessorBypass'
    | 'setYeastProcessorParam';

export type YeastRackAction = Extract<AppAction, { type: RackActionType }>;

/** The rack `action` edits, resolved exactly as its handler resolves it. */
function resolveActionRack(action: YeastRackAction, context: HandlerValidationContext): AddressedRack | null {
    if (action.type === 'addYeastProcessor') {
        return resolveAddRack(action.payload, context);
    }
    return resolveProcessorRack(action.payload, context);
}

/**
 * Whether two rack actions of one batch edit the same rack. Racks duplicated before #7982 share processor ids,
 * so a processor id alone cannot tell two racks apart. An action whose rack does not resolve might edit either
 * rack, so it counts as editing the same one.
 */
export function editsSameRack(
    action: YeastRackAction,
    other: YeastRackAction,
    context: HandlerValidationContext
): boolean {
    const rack = resolveActionRack(action, context);
    const otherRack = resolveActionRack(other, context);
    return !rack || !otherRack || rack.deviceId === otherRack.deviceId;
}

/** The processor `processorId` in `rack`, or `undefined` when no rack resolved or the id is not in it. */
export function findRackProcessor(rack: AddressedRack | null, processorId: string): YeastProcessorInfo | undefined {
    return rack ? findProcessor(rack.state, processorId) : undefined;
}

export function findProcessor(state: YeastState, processorId: string): YeastProcessorInfo | undefined {
    return state.processors.find((candidate) => candidate.id === processorId);
}

export function processorIndex(state: YeastState, processorId: string): number {
    return state.processors.findIndex((candidate) => candidate.id === processorId);
}

/** The rack's processor-id sequence — the only thing `reorderYeastProcessor`'s
 *  guard compares, so a peer editing a parameter never blocks a reorder undo. */
export function processorOrder(state: YeastState): string[] {
    return state.processors.map((processor) => processor.id);
}

/** Move one id from its current position to `toIndex`, returning a new array. */
export function moveProcessorId(order: readonly string[], processorId: string, toIndex: number): string[] {
    const fromIndex = order.indexOf(processorId);
    if (fromIndex < 0 || toIndex < 0 || toIndex >= order.length) {
        return [...order];
    }
    const next = [...order];
    next.splice(fromIndex, 1);
    next.splice(toIndex, 0, processorId);
    return next;
}

/**
 * Structural equality for the snapshot payloads these handlers guard and
 * restore. Both sides are consistently produced JSON-safe data (store reads and
 * describe-time captures, round-tripped through persisted entries verbatim), so
 * a canonical JSON compare sees a peer's param-level edit that a reference
 * compare would miss.
 */
export function isSameSnapshot(left: unknown, right: unknown): boolean {
    return jsonValuesEqual(left, right);
}

/** Empty processor params are the same durable rack state as an omitted map. */
export function isSameProcessorSnapshot(left: YeastProcessorSnapshot, right: YeastProcessorSnapshot): boolean {
    const leftParams = left.params ?? {};
    const rightParams = right.params ?? {};
    if (!jsonValuesEqual({ ...left, params: leftParams }, { ...right, params: rightParams })) {
        return false;
    }
    if (left.type !== 'humanizer') {
        return true;
    }
    return Object.keys(leftParams)
        .filter((key) => key !== 'preset')
        .every(
            (key) =>
                isProcessorScalarWriteEffective(left.type, key, leftParams) ===
                isProcessorScalarWriteEffective(right.type, key, rightParams)
        );
}
