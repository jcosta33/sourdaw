import { undoHistoryStore, type UndoHistoryStoreState } from '#/modules/Command/stores';
import { arrangementStore } from '#/modules/Project/stores';

import { yeastDeviceIdsInProjectOrder } from '../stores/yeastStore';

export const YEAST_DEVICE_TYPE = 'yeast';

type UndoEntry = UndoHistoryStoreState['past'][number];
type ActionUndoEntry = Extract<UndoEntry, { kind: 'action' }>;

type DeviceLike = { readonly id: string; readonly type: string };
type TrackLike = { readonly devices: readonly DeviceLike[] };

type EntryDeviceIds = {
    readonly actions: readonly unknown[];
    readonly ids: readonly string[];
};

const deviceIdsByEntry = new WeakMap<ActionUndoEntry, EntryDeviceIds>();

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

/** A string field inside a time-operation codec object node, or `undefined` when it is absent or not a string. */
function codecStringField(entries: unknown, key: string): string | undefined {
    if (!Array.isArray(entries)) {
        return undefined;
    }
    for (const entry of entries) {
        if (!isRecord(entry) || entry.key !== key) {
            continue;
        }
        const value = entry.value;
        if (isRecord(value) && value.type === 'string' && typeof value.value === 'string') {
            return value.value;
        }
    }
    return undefined;
}

/**
 * Every Yeast device id a value can restore: a device snapshot (`type`, `id`) or a creation payload
 * (`deviceType`, `deviceId`), plain or inside a time-operation codec object node. Fields are matched
 * by name and shape rather than by payload type, so an action added later that carries a device
 * snapshot is covered. The walk is iterative with a visited set, so no payload depth truncates it.
 */
export function collectYeastDeviceIds(value: unknown): string[] {
    const ids = new Set<string>();
    const visited = new Set<object>();
    const pending: unknown[] = [value];
    while (pending.length > 0) {
        const current = pending.pop();
        if (!isRecord(current) || visited.has(current)) {
            continue;
        }
        visited.add(current);
        if (Array.isArray(current)) {
            for (const item of current) {
                pending.push(item);
            }
            continue;
        }
        if (current.type === 'object' && Array.isArray(current.entries)) {
            const deviceType = codecStringField(current.entries, 'type');
            const deviceId = codecStringField(current.entries, 'id');
            if (deviceType === YEAST_DEVICE_TYPE && deviceId !== undefined) {
                ids.add(deviceId);
            }
            const createdType = codecStringField(current.entries, 'deviceType');
            const createdId = codecStringField(current.entries, 'deviceId');
            if (createdType === YEAST_DEVICE_TYPE && createdId !== undefined) {
                ids.add(createdId);
            }
        }
        if (current.type === YEAST_DEVICE_TYPE && typeof current.id === 'string') {
            ids.add(current.id);
        }
        if (current.deviceType === YEAST_DEVICE_TYPE && typeof current.deviceId === 'string') {
            ids.add(current.deviceId);
        }
        for (const child of Object.values(current)) {
            pending.push(child);
        }
    }
    return [...ids];
}

function hasSameActions(left: readonly unknown[], right: readonly unknown[]): boolean {
    return left.length === right.length && left.every((action, index) => action === right[index]);
}

/** An action entry's ids, walked once and reused until one of its actions is replaced. */
function readActionEntryDeviceIds(entry: ActionUndoEntry): readonly string[] {
    const actions = [entry.action, entry.inverseAction, entry.redoAction];
    const cached = deviceIdsByEntry.get(entry);
    if (cached && hasSameActions(cached.actions, actions)) {
        return cached.ids;
    }
    const ids = collectYeastDeviceIds(actions);
    deviceIdsByEntry.set(entry, { actions, ids });
    return ids;
}

function addTrackDeviceIds(tracks: readonly TrackLike[], ids: Set<string>): void {
    for (const track of tracks) {
        for (const device of track.devices) {
            if (device.type === YEAST_DEVICE_TYPE) {
                ids.add(device.id);
            }
        }
    }
}

/**
 * Every Yeast device the project can still bring back or show: the live tracks, the tracks stored
 * in every arrangement, and every device an undo or redo entry can restore. A rack outside this set
 * is unreachable — no track holds its device and no history entry names it — so the rack and its
 * groove assignments can be retired.
 *
 * Undo history is read from its two live stacks (`past` and `future`); the branching tree is not
 * read because switching branches replays nothing. Only action entries are walked: a callback
 * entry's closures cannot be inspected. Devices in a stored arrangement count because switching
 * arrangements does not re-hydrate racks (the hydrate writes them for those devices) — treating
 * them as unreachable would lose their processors on the switch.
 *
 * The ACTIVE arrangement's stored snapshot is skipped: `arrangementStore` refreshes it only when
 * the arrangement is switched away or the project is saved, so between those its tracks may still
 * name a device the musician already removed from the live project. The live tracks are that
 * arrangement's truth.
 */
export function readReachableYeastDeviceIds(): ReadonlySet<string> {
    const ids = new Set<string>();
    for (const deviceId of yeastDeviceIdsInProjectOrder()) {
        ids.add(deviceId);
    }
    const arrangementState = arrangementStore.value;
    if (arrangementState) {
        for (const arrangement of arrangementState.arrangements) {
            if (arrangement.id === arrangementState.activeArrangementId) {
                continue;
            }
            addTrackDeviceIds(arrangement.tracks.tracks, ids);
        }
    }
    const history = undoHistoryStore.value;
    for (const entry of [...(history?.past ?? []), ...(history?.future ?? [])]) {
        if (entry.kind !== 'action') {
            continue;
        }
        for (const deviceId of readActionEntryDeviceIds(entry)) {
            ids.add(deviceId);
        }
    }
    return ids;
}
