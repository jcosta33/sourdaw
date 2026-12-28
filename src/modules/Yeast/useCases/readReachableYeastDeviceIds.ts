import { undoHistoryStore, type UndoHistoryStoreState } from '#/modules/Command/stores';
import { arrangementStore } from '#/modules/Project/stores';

import { yeastDeviceIdsInProjectOrder } from '../stores/yeastStore';

import { collectYeastDeviceIds, YEAST_DEVICE_TYPE } from './collectYeastDeviceIds';

type UndoEntry = UndoHistoryStoreState['past'][number];
type ActionUndoEntry = Extract<UndoEntry, { kind: 'action' }>;

type DeviceLike = { readonly id: string; readonly type: string };
type TrackLike = { readonly devices: readonly DeviceLike[] };

type EntryDeviceIds = {
    readonly actions: readonly unknown[];
    readonly ids: readonly string[];
};

const deviceIdsByEntry = new WeakMap<ActionUndoEntry, EntryDeviceIds>();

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

function addHistoryDeviceIds(history: UndoHistoryStoreState | undefined, ids: Set<string>): void {
    if (!history) {
        return;
    }
    for (const stack of [history.past, history.future]) {
        for (const entry of stack) {
            if (entry.kind !== 'action') {
                continue;
            }
            for (const deviceId of readActionEntryDeviceIds(entry)) {
                ids.add(deviceId);
            }
        }
    }
}

/**
 * Every Yeast device the project can still bring back or show: the live tracks, the tracks stored
 * in the other arrangements, and every device an undo or redo entry can restore. A rack outside this set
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
    addHistoryDeviceIds(undoHistoryStore.value, ids);
    return ids;
}
