import { createAutomergeStorage } from '#/infra/store/storage/createAutomergeStorage';
import { type StorageAdapter } from '#/infra/store/storage/types';
import { valuesEqual } from '#/utils/structuralEquality';

import { type YeastProcessorInfo, type YeastState } from '../models/YeastState';

import { rebasePendingYeastState } from './rebasePendingYeastState';
import { type MutableRecord, type RackCrdtState } from './yeastRackCodec';
import { orderPendingRackWrites, projectPendingRackView } from './yeastRackPendingProjection';
import { createRackRemoval } from './yeastRackRemoval';
import {
    decodeProcessors,
    isSlotCrdtState,
    LEGACY_SHARED_RACK_DEVICE_ID,
    parseYeastSlot,
    resolveYeastRackFor,
    type YeastSlotCrdtState,
    YEAST_SLOT_SCHEMA_VERSION,
} from './yeastRackSlotFormat';
import { createYeastRackSlotWriter, type YeastRackSlotMirror } from './yeastRackSlotWriter';
import {
    applyRackWriteIntents,
    rebaseRackWriteIntents,
    type RackWriteIntent,
    writtenRackDeviceIds,
} from './yeastRackWriteIntents';
import { inspectRawYeastSlot } from './yeastSlotConflicts';

/** The adapter's closure state a command-preview scope must swap out, never share with the live document. */
type YeastDecoderState = {
    readonly decodedRacks: Map<string, RackCrdtState>;
    readonly reconciledSlotState: YeastSlotCrdtState | null;
    readonly projectedView: { readonly deviceId: string | null } | undefined;
};

export type YeastAutomergeStorageInput = {
    /** The owning store's current view — read to carry session-only fields across a decode. */
    getLocalState: () => YeastState | null;
    /** Which device instance the adapter's `YeastState` view reflects. */
    getActiveDeviceId: () => string | null;
    /** True while a change to the active device may not yet have reached `setActiveDevice`. */
    isActiveDeviceChangeDeferred: () => boolean;
    /** First Yeast device id in the project — the owner a legacy shared rack migrates to. */
    resolveFirstYeastDeviceId: () => string | null;
};

export type YeastAutomergeStorageView = {
    storage: StorageAdapter<YeastState>;
    /** Settle only this view's pending unscoped rack edit before its device identity moves. */
    flushPendingRackWrite(): void;
    /**
     * Switch which device's rack the view reflects WITHOUT authoring a write:
     * the new rack is decoded from the slot state this adapter already holds.
     * A device switch never edits shared truth — the next real mutation
     * writes the (identical) rack back under the new device's key.
     */
    setActiveDevice(deviceId: string | null): void;
    /**
     * The device the view currently reflects. It trails the active device until the device-switch
     * projection runs (store notifications are deferred inside a batch), and it is the device an
     * unnamed write is authored for.
     */
    viewedDeviceId(): string | null;
    /**
     * One device's rack, independent of which device is active, with its newest pending write laid over
     * it. For a device the view is not showing, inside a transaction that is the transaction's own writes
     * and the unscoped write's, never another open transaction's; outside every transaction it is every
     * pending write. The viewed device is the exception: its rack is the store's live value, which every
     * owner shares, so it can include another open transaction's uncommitted edit. Outside every
     * transaction a view switch to a device therefore shows that device's newest pending write from another
     * open transaction; if the musician then edits a processor only that write holds and that transaction
     * rolls back, the processor persists through the edit, because the rebase compares whole processors
     * (#8671).
     */
    readRack(deviceId: string): YeastState;
    /**
     * Run `write` (a store `set`) so the write it authors also puts `processors` under `deviceId`'s
     * key, without moving the active device or the visible rack.
     */
    withRackWrittenForDevice(deviceId: string, processors: readonly YeastProcessorInfo[], write: () => void): void;
    /**
     * Run `write` (a store `set`) so the write it authors drops the racks stored under `deviceIds`
     * from the document slot — the maintenance write for racks no track, device or undo entry can
     * reach any more. It edits no rack and writes no processors.
     */
    withRacksRemoved(deviceIds: readonly string[], write: () => void): void;
    /**
     * Every device id the adapter holds a rack for — document-decoded and
     * locally written alike, including the parked legacy key. The union the
     * whole-project readers (groove-assignment reconcile) iterate; unlike a
     * track-store enumeration it also covers devices that live only in
     * stored arrangements.
     */
    listRackDeviceIds(): string[];
};

export function createYeastAutomergeStorage(input: YeastAutomergeStorageInput): YeastAutomergeStorageView {
    const { getLocalState, getActiveDeviceId, isActiveDeviceChangeDeferred, resolveFirstYeastDeviceId } = input;
    /** The device the view reflects: the one a write authored now is for. */
    function authoringDeviceId(): string | null {
        return projectedView === undefined ? getActiveDeviceId() : projectedView.deviceId;
    }

    /** The device-addressed rack write being authored, read by the write-metadata capture. */
    let deviceRackWriteInProgress: Extract<RackWriteIntent, { kind: 'device' }> | null = null;
    /** Stamps each intent with its place in the order every owner's writes were authored. */
    let lastWriteSequence = 0;
    function nextWriteSequence(): number {
        lastWriteSequence += 1;
        return lastWriteSequence;
    }
    /** Decoded-slot working state shared with the rack slot writer. */
    const mirror: YeastRackSlotMirror = {
        decodedRacks: new Map<string, RackCrdtState>(),
        reconciledSlotState: null,
    };
    const rackSlotWriter = createYeastRackSlotWriter({ mirror, resolveFirstYeastDeviceId });
    const rackRemoval = createRackRemoval({ nextWriteSequence });

    function buildViewState(rack: RackCrdtState | undefined): YeastState {
        const local = getLocalState();
        const state: YeastState = {
            processors: rack ? decodeProcessors(rack) : [],
            uiLevel: local?.uiLevel ?? 1,
        };
        if (local?.runtimeStatus) {
            state.runtimeStatus = local.runtimeStatus;
        }
        if (local?.runtimeError) {
            state.runtimeError = local.runtimeError;
        }
        return state;
    }

    // Device the view last projected (`undefined` = never). A decode keeps it inside a store batch, where the deferred
    // notification will call `setActiveDevice` and moving early lays the old device's pending value over the new rack;
    // outside one the view follows the active device live, and a preview, whose writes never notify, must follow it too.
    // Returning to a device after another view is a new activation.
    let projectedView: { readonly deviceId: string | null } | undefined;

    function rememberProjectedDevice(deviceId: string | null): boolean {
        if (projectedView !== undefined && projectedView.deviceId === deviceId) {
            return false;
        }
        projectedView = { deviceId };
        return true;
    }

    function projectionForDecode(): string | null {
        if (projectedView === undefined || !isActiveDeviceChangeDeferred()) {
            rememberProjectedDevice(getActiveDeviceId());
        }
        return authoringDeviceId();
    }

    /**
     * The base a write with no recorded intent rebases over: the rack the document holds for the
     * device the view reflects, or an empty rack when the view reflects no device.
     */
    function unrecordedBaseProcessors(
        deviceId: string | null,
        doc: MutableRecord,
        key: string
    ): readonly YeastProcessorInfo[] {
        if (deviceId === null) {
            return [];
        }
        return rackSlotWriter.hydratedProcessorsFromDoc(doc, key, deviceId);
    }

    // The slot stays a literal: the projection-completeness guard finds CRDT root slots by scanning
    // for literal keys, and it must equal `YEAST_SLOT_KEY`.
    const rawStorage = createAutomergeStorage<YeastState, readonly RackWriteIntent[]>('root', 'yeast', {
        // All three are replaced, never mutated, so a captured snapshot stays valid.
        decoderState: {
            capture: () => ({
                decodedRacks: mirror.decodedRacks,
                reconciledSlotState: mirror.reconciledSlotState,
                projectedView,
            }),
            restore: (state: YeastDecoderState) => {
                mirror.decodedRacks = state.decodedRacks;
                mirror.reconciledSlotState = state.reconciledSlotState;
                projectedView = state.projectedView;
            },
        },
        fromCrdt: (value) => {
            mirror.decodedRacks = parseYeastSlot(value);
            mirror.reconciledSlotState = null;
            return buildViewState(
                resolveYeastRackFor(mirror.decodedRacks, projectionForDecode(), resolveFirstYeastDeviceId())
            );
        },
        // Re-decode the committed slot so an aborted write cannot leave its device-scoped mirror projection stale.
        reprojectCommittedOnAbort: true,
        // Audit CC-2 — projection default for a document without this slot, so
        // hydrate never writes the previous project's cache back into truth.
        hydrateMissing: () => {
            mirror.decodedRacks = new Map();
            mirror.reconciledSlotState = null;
            projectionForDecode();
            return buildViewState(undefined);
        },
        resolveCrdtConflicts: (values) => {
            const merged = rackSlotWriter.reconcileSlotConflicts(values);
            mirror.decodedRacks = new Map(Object.entries(merged.racks));
            mirror.reconciledSlotState = merged;
            return buildViewState(
                resolveYeastRackFor(mirror.decodedRacks, projectionForDecode(), resolveFirstYeastDeviceId())
            );
        },
        readRawCrdtValues: (document, slotKey) =>
            inspectRawYeastSlot(document, slotKey, YEAST_SLOT_SCHEMA_VERSION, isSlotCrdtState)?.values,
        // Every write records the device it is for AND its own rack when it is authored, so the commit
        // reads neither which device is projected by then nor the pending value: a device switch inside
        // the open transaction replaces that value with another device's rack (`setProjected`), and a
        // copied rack lands under the copy's id whatever is selected. `beforeValue` and `nextValue` are
        // the view's racks — the view reflects the authoring device — so they are this write's base and
        // its processors.
        writeMetadata: {
            captureMode: 'values',
            capture: ({ beforeValue, nextValue, operation }) => {
                if (operation === 'clear') {
                    return null;
                }
                const removalIntent = rackRemoval.captureIntent();
                if (removalIntent !== null) {
                    return [removalIntent];
                }
                if (deviceRackWriteInProgress) {
                    return [deviceRackWriteInProgress];
                }
                const processors = nextValue?.processors ?? [];
                const baseProcessors = beforeValue?.processors ?? [];
                // A set that leaves the rack as it was (a runtime-status or UI-level publish) changes no
                // device's rack. Recording it would let the commit create a rack key, or adopt a parked
                // legacy rack, under whichever device the view reflects, inside an unrelated edit. An empty
                // journal is still a recorded intent, so the write keeps its own commit and never falls
                // back to the pending value.
                if (valuesEqual(processors, baseProcessors)) {
                    return [];
                }
                return [
                    {
                        kind: 'active',
                        sequence: nextWriteSequence(),
                        deviceId: authoringDeviceId(),
                        processors,
                        baseProcessors,
                    },
                ];
            },
            reduce: ({ current, captured }) => (current === null ? captured : [...current, ...captured]),
        },
        mutateCrdtWithMetadata: ({ doc, key, value, metadata }) => {
            if (value === null) {
                delete doc[key];
                return;
            }
            // A value with no recorded intent is a write nothing authored through `set` (no capture ran):
            // it belongs to the device the view reflects and writes the pending value.
            // Its base is the rack the document holds, so the rebase below writes it verbatim.
            const unrecordedDeviceId = authoringDeviceId();
            const authored: readonly RackWriteIntent[] = metadata ?? [
                {
                    kind: 'active',
                    sequence: nextWriteSequence(),
                    deviceId: unrecordedDeviceId,
                    processors: value.processors,
                    baseProcessors: unrecordedBaseProcessors(unrecordedDeviceId, doc, key),
                },
            ];
            // A write is a delta over the rack the document holds now, so owners that wrote the same
            // rack concurrently, or a peer's merged edit, survive the commit.
            const intents = rebaseRackWriteIntents(authored, (deviceId) =>
                rackSlotWriter.hydratedProcessorsFromDoc(doc, key, deviceId)
            );
            applyRackWriteIntents(
                intents,
                (deviceId, processors) => {
                    rackSlotWriter.mutateRackSlot({ doc, key, deviceId, processors });
                },
                (deviceIds) => {
                    rackSlotWriter.removeDeviceRacks({ doc, key, deviceIds });
                }
            );
        },
        pendingView: {
            project: (groups) => projectRackView(authoringDeviceId(), groups),
        },
        rebasePending: rebasePendingYeastState,
    });

    let syncingPreviewDevice = false;

    function syncPreviewActiveDevice(): void {
        if (syncingPreviewDevice || !rawStorage.isIsolated?.() || isActiveDeviceChangeDeferred()) {
            return;
        }
        syncingPreviewDevice = true;
        try {
            // Decode the preview's own document slot before comparing or projecting.
            rawStorage.get();
            const activeDeviceId = getActiveDeviceId();
            if (!rememberProjectedDevice(activeDeviceId)) {
                return;
            }
            rawStorage.setProjected?.(buildStoredViewState(activeDeviceId));
        } finally {
            syncingPreviewDevice = false;
        }
    }

    const storage: StorageAdapter<YeastState> = {
        ...rawStorage,
        get: () => {
            syncPreviewActiveDevice();
            return rawStorage.get();
        },
        set: (value) => {
            syncPreviewActiveDevice();
            rawStorage.set(value);
        },
        clear: () => {
            syncPreviewActiveDevice();
            rawStorage.clear();
        },
    };

    /**
     * A device's rack as the view reads it now: the decoded rack with the caller's pending journal
     * replayed over it. The decoded mirror alone would lag every edit since the last hydrate (audit
     * CC-1 skips this slot's projection on local writes).
     */
    function readCurrentRack(deviceId: string): YeastState {
        syncPreviewActiveDevice();
        // A preview keeps its own journal and value; outside one the journal projection is the
        // owner-scoped rack, so a transaction never reads another open owner's uncommitted edit
        // through the shared store value.
        if (rawStorage.isIsolated?.() && deviceId === authoringDeviceId()) {
            return (
                getLocalState() ??
                buildViewState(resolveYeastRackFor(mirror.decodedRacks, deviceId, resolveFirstYeastDeviceId()))
            );
        }
        return buildStoredViewState(deviceId);
    }

    function projectRackView(deviceId: string | null, journals: readonly (readonly RackWriteIntent[])[]): YeastState {
        return projectPendingRackView({
            deviceId,
            journals,
            decodedRacks: mirror.decodedRacks,
            firstYeastDeviceId: resolveFirstYeastDeviceId(),
            localState: getLocalState(),
            buildView: buildViewState,
        });
    }

    /** A device's rack as stored, with its still-pending writes laid over the decoded rack. */
    function buildStoredViewState(deviceId: string | null): YeastState {
        return projectRackView(deviceId, rawStorage.readPendingWriteMetadata());
    }

    return {
        storage,
        flushPendingRackWrite: () => {
            rawStorage.flushPendingUnscopedWrite();
        },
        setActiveDevice: (deviceId) => {
            if (rawStorage.isIsolated?.()) {
                rawStorage.get();
            }
            // No-op unless the resolved device changed: this fires on every
            // track-store notification, and re-projecting an unchanged device
            // would overwrite a still-pending rack edit with the (older)
            // decoded rack — the storage layer's `setProjected` replaces the
            // visible pending's value (its sanitizer contract), silently
            // reverting the edit.
            if (!rememberProjectedDevice(deviceId)) {
                return;
            }
            // `setProjected` replaces the visible value without authoring a
            // write and notifies the store's subscribers when it changed.
            // The view moves to the device's rack as it stands with its pending writes, so a later `set`
            // is authored against the rack the musician sees rather than the older committed one.
            rawStorage.setProjected?.(buildStoredViewState(deviceId), { retireDeferredBaseline: true });
        },
        viewedDeviceId: () => {
            syncPreviewActiveDevice();
            return authoringDeviceId();
        },
        readRack: readCurrentRack,
        withRackWrittenForDevice: (deviceId, processors, write) => {
            deviceRackWriteInProgress = {
                kind: 'device',
                sequence: nextWriteSequence(),
                deviceId,
                processors,
                baseProcessors: readCurrentRack(deviceId).processors,
            };
            try {
                write();
            } finally {
                deviceRackWriteInProgress = null;
            }
        },
        withRacksRemoved: rackRemoval.withRacksRemoved,
        listRackDeviceIds: () => {
            // The same journals the rack projection reads, so a device whose only rack is a pending
            // write is listed from outside its owner's scope too, and inside a transaction only its own.
            const writtenIds = writtenRackDeviceIds(orderPendingRackWrites(rawStorage.readPendingWriteMetadata()));
            const firstDeviceId = resolveFirstYeastDeviceId();
            // A write to the first device, which holds no rack of its own, adopts the parked legacy rack
            // when it commits, so that rack is the device's and is not listed beside it.
            const writeAdoptsParkedRack =
                firstDeviceId !== null && writtenIds.includes(firstDeviceId) && !mirror.decodedRacks.has(firstDeviceId);
            const adoptedParkedRackId = writeAdoptsParkedRack ? LEGACY_SHARED_RACK_DEVICE_ID : null;
            const storedIds = new Set(mirror.decodedRacks.keys());
            if (adoptedParkedRackId !== null) {
                storedIds.delete(adoptedParkedRackId);
            }
            return [...new Set([...storedIds, ...writtenIds])];
        },
    };
}
