/**
 * Yeast store — the serializable projection used by the UI and use cases.
 *
 * Worker handles, racks, and processor instances live in the engine
 * runtime. This store never holds those handles or executes MIDI processing.
 *
 * Rack state is scoped per device instance (issue #2422): the CRDT slot holds
 * one rack per Yeast device id, and this store's `YeastState` is the ACTIVE
 * device's rack. The panel sets the active device when it opens; with no
 * explicit device the active rack resolves to the first Yeast device in the
 * project (the same instance a legacy shared rack migrates to), so every
 * use case that reads and writes `yeastStore` edits exactly one device's
 * rack.
 */

import { areStoreNotificationsDeferred, createStore } from '#/infra/store/createStore';
import { type Store } from '#/infra/store/types';
import { trackStore } from '#/modules/Arrangement/stores';

import { type YeastProcessorInfo, type YeastState } from '../models/YeastState';

import { createYeastAutomergeStorage } from './yeastAutomergeStorage';
import { defaultYeastState, LEGACY_SHARED_RACK_DEVICE_ID } from './yeastRackSlotFormat';

export type { YeastProcessorInfo, YeastProcessorType, YeastState } from '../models/YeastState';
export { LEGACY_SHARED_RACK_DEVICE_ID } from './yeastRackSlotFormat';

// Single source for the empty rack: the store seeds with it and the storage
// adapter projects it when the document has no `yeast` slot (audit CC-2).
const defaultState: YeastState = defaultYeastState;

/**
 * First Yeast device id in PROJECT ORDER — the instance a legacy shared rack
 * migrates to. Deliberately selection-independent: the adoption target is a
 * CRDT-side contract, and track selection is concurrently-editable state, so
 * two peers with divergent selections would each adopt the parked rack under
 * a different device id and the merged document would carry the rack twice —
 * the "exactly one device" invariant the storage adapter states. Project
 * order is identical on every peer, so concurrent adoptions collapse to one
 * key under merge.
 */
function firstYeastDeviceIdInProjectOrder(): string | null {
    return yeastDeviceIdsInProjectOrder()[0] ?? null;
}

/**
 * Device the store resolves when nothing is pinned: the selected track's
 * first Yeast device, then project order — a DISPLAY choice, so the panel
 * usually opens on what the musician sees selected. It must not be used for
 * legacy-rack adoption; that owner is
 * {@link firstYeastDeviceIdInProjectOrder}.
 */
function firstYeastDeviceId(): string | null {
    const tracks = trackStore.value;
    if (!tracks) {
        return null;
    }
    const ordered = tracks.selectedTrackId
        ? [
              ...tracks.tracks.filter((track) => track.id === tracks.selectedTrackId),
              ...tracks.tracks.filter((track) => track.id !== tracks.selectedTrackId),
          ]
        : tracks.tracks;
    for (const track of ordered) {
        const device = track.devices.find((candidate) => candidate.type === 'yeast');
        if (device) {
            return device.id;
        }
    }
    return null;
}

/** Device the panel pinned, if any; `null` means resolve from the project. */
let explicitActiveDeviceId: string | null = null;

function activeYeastDeviceId(): string | null {
    return explicitActiveDeviceId ?? firstYeastDeviceId();
}

/**
 * The device whose rack the store reflects: the pinned device, else the
 * selected track's first Yeast device, else project order; `null` when the
 * project holds no Yeast device and nothing is pinned.
 */
export function getActiveYeastDeviceId(): string | null {
    return activeYeastDeviceId();
}

/**
 * The device a rack edit addressed to `deviceId` writes when that is not the rack the store
 * reflects; `null` when the edit addresses the reflected rack — it names no device, or names the
 * viewed one. The viewed device, not the freshly resolved active one, decides: the two differ
 * between a selection change and its deferred projection, and `yeastStore.value` is only
 * the rack of the viewed device.
 */
export function nonActiveYeastDeviceId(deviceId: string | null): string | null {
    return deviceId === yeastStorageView.viewedDeviceId() ? null : deviceId;
}

/**
 * Every Yeast device id in project order — the per-device write order the
 * flat project-file hydration uses, and the enumeration behind
 * {@link firstYeastDeviceIdInProjectOrder}.
 */
export function yeastDeviceIdsInProjectOrder(): string[] {
    const tracks = trackStore.value;
    if (!tracks) {
        return [];
    }
    const deviceIds: string[] = [];
    for (const track of tracks.tracks) {
        for (const device of track.devices) {
            if (device.type === 'yeast') {
                deviceIds.push(device.id);
            }
        }
    }
    return deviceIds;
}

/** The Yeast device a track's rack lives under — its first Yeast instance. */
function yeastDeviceIdForTrack(trackId: string): string | null {
    const tracks = trackStore.value;
    const track = tracks?.tracks.find((candidate) => candidate.id === trackId);
    const device = track?.devices.find((candidate) => candidate.type === 'yeast');
    return device?.id ?? null;
}

function readInitialYeastState(): YeastState | null {
    return null;
}

const localStateReader: { read: () => YeastState | null } = { read: readInitialYeastState };
const yeastStorageView = createYeastAutomergeStorage({
    getLocalState: (): YeastState | null => localStateReader.read(),
    getActiveDeviceId: activeYeastDeviceId,
    isActiveDeviceChangeDeferred: areStoreNotificationsDeferred,
    resolveFirstYeastDeviceId: firstYeastDeviceIdInProjectOrder,
});

export const yeastStore: Store<YeastState> = createStore<YeastState>({
    storage: yeastStorageView.storage,
    initialData: defaultState,
});

function readCurrentYeastState(): YeastState | null {
    return yeastStore.value;
}

localStateReader.read = readCurrentYeastState;

/**
 * Land any still-pending rack write under the device it was authored for
 * BEFORE the active device can move. The storage layer's device-switch
 * projection replaces a visible pending write's value (its sanitizer
 * contract), so an unflushed edit would be silently reverted — or flushed
 * under the wrong device's key. The storage view's flush authority is bound
 * to its private unscoped commit owner, so it cannot publish another adapter's
 * write or a write owned by an open action transaction. The one residual window
 * — an unscoped rack write pending while NO panel pins a device and the
 * project-order resolution changes in the same frame — has no writer in
 * production: rack edits come from the pinned panel or scoped transactions.
 */
function flushPendingRackWrites(): void {
    yeastStorageView.flushPendingRackWrite();
}

/**
 * Pin which device's rack the store reflects (the panel does this on open,
 * and clears it on close). No-ops when the resolved view is unchanged.
 */
export function setActiveYeastDevice(deviceId: string | null): void {
    flushPendingRackWrites();
    explicitActiveDeviceId = deviceId;
    yeastStorageView.setActiveDevice(activeYeastDeviceId());
}

/**
 * One device's rack, independent of the active device — the per-instance read
 * the audio scheduling paths use so each rack processes its own processors.
 * Inside an action transaction it includes the racks that transaction has
 * already written through {@link writeYeastRackForDevice}. For a device the
 * view is not showing it never includes another open transaction's uncommitted
 * writes; the viewed device reads the store's live value, shared by every
 * owner, so it can. Outside every transaction it shows every pending write.
 */
export function readYeastRack(deviceId: string): YeastState {
    return yeastStorageView.readRack(deviceId);
}

/**
 * Put `processors` under another device's rack key as part of the open action's write, leaving the
 * active device and the visible rack where they are. The copy of a device under a new id and an
 * edit addressed to a device that is not the active one use it.
 */
export function writeYeastRackForDevice(deviceId: string, processors: readonly YeastProcessorInfo[]): void {
    const state = yeastStore.value;
    if (!state) {
        throw new Error('writeYeastRackForDevice: the Yeast store holds no state to write a rack through');
    }
    yeastStorageView.withRackWrittenForDevice(deviceId, processors, () => {
        yeastStore.set(state);
    });
}

/**
 * Every rack this session holds — the union the whole-project readers use
 * (groove-assignment reconcile), so a rack is never judged orphaned just
 * because its device is not the active one or lives only in a stored
 * arrangement. The active device's entry is its live view.
 */
export function readAllYeastRacks(): YeastState[] {
    return readAllYeastRackEntries().map((entry) => entry.state);
}

/**
 * Retire the racks stored under `deviceIds` from the document slot. The caller says which racks no
 * track, device or undo entry can reach any more; the write records no device edit and authors no
 * undo entry, so it only drops stored truth the musician can no longer see or restore.
 */
export function removeYeastRacks(deviceIds: readonly string[]): void {
    if (deviceIds.length === 0) {
        return;
    }
    const state = yeastStore.value;
    if (!state) {
        return;
    }
    yeastStorageView.withRacksRemoved(deviceIds, () => {
        yeastStore.set(state);
    });
}

/**
 * {@link readAllYeastRacks} with each rack's device id, so a caller can tell the racks of the
 * project's devices from the leftover rack of a deleted device. A parked legacy rack that the
 * project's first device adopts is the same rack as that device's, so it is listed once, under
 * the device.
 */
export function readAllYeastRackEntries(): { deviceId: string; state: YeastState }[] {
    const firstDeviceId = yeastDeviceIdsInProjectOrder()[0];
    const storedIds = yeastStorageView.listRackDeviceIds();
    const adoptsLegacyRack = firstDeviceId !== undefined && !storedIds.includes(firstDeviceId);
    return storedIds.map((storedId) => {
        // The adopting device's read resolves to the parked rack's state, so the entry carries the
        // device's id: the rack neither disappears from the listing nor appears twice.
        const deviceId = adoptsLegacyRack && storedId === LEGACY_SHARED_RACK_DEVICE_ID ? firstDeviceId : storedId;
        return { deviceId, state: yeastStorageView.readRack(deviceId) };
    });
}

/**
 * The explicit device pin, `null` when the active rack resolves from
 * selection. Callers that temporarily pin another device (the runtime-status
 * publish) capture and restore this.
 */
export function getPinnedYeastDevice(): string | null {
    return explicitActiveDeviceId;
}

/**
 * One TRACK's rack: the rack of the Yeast device that lives on that track —
 * the per-instance read the offline render uses, because an offline render
 * processes every track and must run each one's notes through its own
 * device's processors. A track without a Yeast device renders through an
 * EMPTY rack (pass-through), never another device's rack.
 */
export function readYeastRackForTrack(trackId: string): YeastState {
    const deviceId = yeastDeviceIdForTrack(trackId);
    return deviceId !== null ? readYeastRack(deviceId) : defaultYeastState;
}

// Device identity lives in the tracks slot: when it changes (a Yeast device
// added or removed, selection moved), the active rack re-resolves so the
// store never keeps showing a rack whose device no longer exists — and a
// newly added first device immediately adopts a parked legacy rack. Pending
// writes land first, under the device they were authored for.
trackStore.subscribe(() => {
    flushPendingRackWrites();
    yeastStorageView.setActiveDevice(activeYeastDeviceId());
});
