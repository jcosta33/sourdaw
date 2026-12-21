import { change, clone, from, getConflicts, merge, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { batchStoreUpdates } from '#/infra/store/createStore';
import {
    configureAutomergeStoragePort,
    createAutomergeStorage,
    createAutomergeStoragePreview,
    flushAutomergeStorageWrites,
    runWithAutomergeStorageTransaction,
    type AutomergeStoragePreview,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';

import {
    createDefaultPattern,
    decodeArpPatternParams,
    defaultStep,
    DEFAULT_ARP_PATTERN_LENGTH,
    withArpPatternParams,
} from '../../models/ArpPattern';
import { hydrateYeastState } from '../../useCases/hydrateYeastState';
import {
    readAllYeastRackEntries,
    readAllYeastRacks,
    readYeastRack,
    setActiveYeastDevice,
    yeastStore,
    writeYeastRackForDevice,
    type YeastProcessorInfo,
    type YeastState,
} from '../yeastStore';

// Rack state is scoped per device instance (issue #2422): every write below
// lands in `racks[DEVICE_ID]`, and the active device resolves through the
// project's tracks exactly as production does.
const DEVICE_ID = 'device-a';
const SECOND_DEVICE_ID = 'device-b';
type TestDocument = { foreign?: { marker: string }; yeast?: unknown };

function yeastDevice(deviceId: string): {
    id: string;
    name: string;
    type: 'yeast';
    bypassed: boolean;
    parameterValues: Record<string, never>;
} {
    return { id: deviceId, name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} };
}

function seedYeastDevice(deviceId: string): void {
    const track = createTrack({ id: 'track-yeast', name: 'Yeast track', kind: 'midi' });
    track.devices.push(yeastDevice(deviceId));
    trackStore.set({ ...defaultTrackState, tracks: [track], selectedTrackId: 'track-yeast' });
}

/** One track per device, first track selected — the first device is `first`. */
function seedYeastDevices(first: string, second: string): void {
    const firstTrack = createTrack({ id: 'track-yeast', name: 'Yeast track', kind: 'midi' });
    firstTrack.devices.push(yeastDevice(first));
    const secondTrack = createTrack({ id: 'track-yeast-2', name: 'Yeast track 2', kind: 'midi' });
    secondTrack.devices.push(yeastDevice(second));
    trackStore.set({ ...defaultTrackState, tracks: [firstTrack, secondTrack], selectedTrackId: 'track-yeast' });
}

function processor(id: string, bypassed = false): YeastProcessorInfo {
    return { id, type: 'groove', name: id, bypassed };
}

function ratedProcessor(id: string, rate: number): YeastProcessorInfo {
    return { ...processor(id), params: { rate_denom: rate } };
}

describe('yeastStore', () => {
    let document: Doc<TestDocument>;

    // Inside this closure `document` is the Automerge doc, not the jsdom
    // global — keep every doc assertion here for that reason.
    type PersistedRack = {
        deleted: boolean;
        order?: number;
        value: YeastProcessorInfo;
    };

    function persistedRackOrUndefined(deviceId: string): Record<string, PersistedRack> | undefined {
        const slot = document.yeast as
            { racks?: Record<string, { processors: Record<string, PersistedRack> }> } | undefined;
        return slot?.racks?.[deviceId]?.processors;
    }

    function persistedRack(deviceId: string): Record<string, PersistedRack> {
        return persistedRackOrUndefined(deviceId)!;
    }

    function addPeerProcessor(deviceId: string, id: string, rate: number): void {
        document = change(document, (draft) => {
            const slot = draft.yeast as { racks: Record<string, { processors: Record<string, unknown> }> };
            const rack = slot.racks[deviceId];
            if (!rack) {
                throw new Error(`Expected a rack for ${deviceId}`);
            }
            rack.processors[id] = { deleted: false, order: 1, value: ratedProcessor(id, rate) };
        });
    }

    function removePeerProcessor(deviceId: string, id: string): void {
        document = change(document, (draft) => {
            const slot = draft.yeast as { racks: Record<string, { processors: Record<string, unknown> }> };
            delete slot.racks[deviceId]!.processors[id];
        });
    }

    function setPeerRate(deviceId: string, id: string, rate: number): void {
        document = change(document, (draft) => {
            const slot = draft.yeast as {
                racks: Record<string, { processors: Record<string, { value: { params: Record<string, number> } }> }>;
            };
            const processor = slot.racks[deviceId]!.processors[id]!;
            processor.value.params.rate_denom = rate;
        });
    }

    function alivePersistedIds(deviceId: string): string[] {
        return Object.entries(persistedRack(deviceId))
            .filter(([, entry]) => !entry.deleted)
            .map(([id]) => id)
            .toSorted();
    }

    beforeEach(() => {
        document = from({});
        configureAutomergeStoragePort({
            getDoc: () => document,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                document = change(document, (draft) => changeFn(draft as unknown as Record<string, unknown>));
            },
        });
        // Hydrate the fresh (slot-less) document so the storage adapter's
        // per-device decode mirror resets between tests — module state the
        // adapter otherwise carries across documents.
        yeastStore.hydrate();
        setActiveYeastDevice(null);
        seedYeastDevice(DEVICE_ID);
        yeastStore.set({ processors: [], uiLevel: 1 });
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        setActiveYeastDevice(null);
        trackStore.set(defaultTrackState);
    });

    it('stores the serializable processor projection and runtime availability only', () => {
        yeastStore.set({
            processors: [
                {
                    id: 'arp-1',
                    type: 'arpeggiator',
                    name: 'Arpeggiator',
                    bypassed: false,
                    params: { rate_denom: 16 },
                },
            ],
            uiLevel: 2,
            runtimeStatus: 'ready',
        });

        expect(yeastStore.value).toEqual({
            processors: [
                {
                    id: 'arp-1',
                    type: 'arpeggiator',
                    name: 'Arpeggiator',
                    bypassed: false,
                    params: { rate_denom: 16 },
                },
            ],
            uiLevel: 2,
            runtimeStatus: 'ready',
        });
        expect(yeastStore.value).not.toHaveProperty('rackInstance');
        expect(yeastStore.value).not.toHaveProperty('_worker');
    });

    it('continues to accept serialized projections without optional parameter state', () => {
        yeastStore.set({
            processors: [{ id: 'arp-1', type: 'arpeggiator', name: 'Arpeggiator', bypassed: false }],
            uiLevel: 1,
        });

        expect(yeastStore.value?.processors[0]).toEqual({
            id: 'arp-1',
            type: 'arpeggiator',
            name: 'Arpeggiator',
            bypassed: false,
        });
    });

    it('persists processor identity in the active device rack of the project CRDT slot', () => {
        yeastStore.set({
            processors: [{ id: 'groove-durable-id', type: 'groove', name: 'Groove', bypassed: false }],
            uiLevel: 1,
        });
        flushAutomergeStorageWrites();

        expect(document.yeast).toEqual({
            schemaVersion: 2,
            racks: {
                [DEVICE_ID]: {
                    schemaVersion: 1,
                    processors: {
                        'groove-durable-id': {
                            deleted: false,
                            order: 0,
                            value: {
                                id: 'groove-durable-id',
                                type: 'groove',
                                name: 'Groove',
                                bypassed: false,
                                params: {},
                            },
                        },
                    },
                },
            },
        });
        expect(document.yeast).not.toHaveProperty('uiLevel');
    });

    // ── Per-device scoping (issue #2422) ─────────────────────────────────────
    //
    // Two Yeast devices are two racks: adding, reordering, or bypassing on one
    // instance must leave the other's slot entry and decoded rack untouched.

    it('flushes the authored rack without publishing another storage owner during a track-driven switch', () => {
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
        setActiveYeastDevice(null);
        flushAutomergeStorageWrites();

        const foreignStorage = createAutomergeStorage<{ marker: string }>('root', 'foreign');
        yeastStore.set({ processors: [processor('authored-on-a')], uiLevel: 1 });
        expect(persistedRackOrUndefined(DEVICE_ID) ?? {}).not.toHaveProperty('authored-on-a');
        foreignStorage.set({ marker: 'foreign-pending' });

        const tracks = trackStore.value;
        if (!tracks) {
            throw new Error('Expected seeded tracks');
        }
        trackStore.set({ ...tracks, selectedTrackId: 'track-yeast-2' });

        expect(persistedRackOrUndefined(SECOND_DEVICE_ID) ?? {}).not.toHaveProperty('authored-on-a');
        expect(document.foreign).toBeUndefined();
        expect(Object.keys(persistedRack(DEVICE_ID))).toEqual(['authored-on-a']);
        expect(yeastStore.value?.processors).toEqual([]);

        foreignStorage.flushPendingUnscopedWrite();
        expect(document.foreign).toEqual({ marker: 'foreign-pending' });
    });

    describe('inside a command-preview scope', () => {
        function readYeastInPreview(editPreviewDocument: (draft: TestDocument) => void): YeastProcessorInfo[] {
            const previewDocument = change(clone(document), editPreviewDocument);
            const preview = createAutomergeStoragePreview(new Map([['root', previewDocument]]));
            try {
                return preview.scope(() => yeastStore.value?.processors ?? []);
            } finally {
                preview.release();
            }
        }

        /**
         * A preview whose project no longer holds the live selection's track
         * resolves its active device to the first remaining track instead.
         */
        function readYeastWithoutTrackInPreview(removedTrackId: string): YeastProcessorInfo[] {
            return readYeastInPreview((draft) => {
                const slot = (draft as { tracks?: { tracks: { id: string }[] } }).tracks;
                if (!slot) {
                    throw new Error('Expected the seeded tracks slot');
                }
                slot.tracks.splice(
                    slot.tracks.findIndex((track) => track.id === removedTrackId),
                    1
                );
            });
        }

        it('keeps a pending rack edit on its own device when the preview selects another device', () => {
            seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
            setActiveYeastDevice(null);
            yeastStore.set({ processors: [processor('base-on-a')], uiLevel: 1 });
            flushAutomergeStorageWrites();
            yeastStore.set({ processors: [processor('base-on-a'), processor('pending-on-a')], uiLevel: 1 });

            expect(readYeastWithoutTrackInPreview('track-yeast')).toEqual([]);
            setActiveYeastDevice(DEVICE_ID);
            flushAutomergeStorageWrites();

            expect(Object.keys(persistedRack(DEVICE_ID)).sort()).toEqual(['base-on-a', 'pending-on-a']);
            expect(persistedRackOrUndefined(SECOND_DEVICE_ID)).toBeUndefined();
            expect(yeastStore.value?.processors.map((entry) => entry.id)).toEqual(['base-on-a', 'pending-on-a']);
            expect(readYeastRack(SECOND_DEVICE_ID).processors).toEqual([]);
        });

        function rackKeysInPreview(preview: AutomergeStoragePreview, deviceId: string): string[] {
            const slot = preview.getDocument('root')?.yeast as
                { racks?: Record<string, { processors: Record<string, unknown> }> } | undefined;
            return Object.keys(slot?.racks?.[deviceId]?.processors ?? {});
        }

        it('writes an unnamed rack edit to the device the live view reflects when the selection moved in a batch', () => {
            seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
            setActiveYeastDevice(null);
            flushAutomergeStorageWrites();
            const tracks = trackStore.value;
            if (!tracks) {
                throw new Error('Expected seeded tracks');
            }
            const edit: YeastState = { processors: [processor('written-unnamed')], uiLevel: 1 };
            let previewOnLiveDevice: string[] = [];
            let previewOnSelectedDevice: string[] = [];

            batchStoreUpdates(() => {
                // The selection reaches the document, but the track-store notification, and so the
                // Yeast projection, is deferred to the end of the batch: the view still shows device A.
                trackStore.set({ ...tracks, selectedTrackId: 'track-yeast-2' });
                flushAutomergeStorageWrites();

                const preview = createAutomergeStoragePreview(new Map([['root', document]]));
                try {
                    preview.scope(() => {
                        yeastStore.set(edit);
                    });
                    previewOnLiveDevice = rackKeysInPreview(preview, DEVICE_ID);
                    previewOnSelectedDevice = rackKeysInPreview(preview, SECOND_DEVICE_ID);
                } finally {
                    preview.release();
                }

                yeastStore.set(edit);
                flushAutomergeStorageWrites();
            });

            expect(Object.keys(persistedRack(DEVICE_ID))).toEqual(['written-unnamed']);
            expect(persistedRackOrUndefined(SECOND_DEVICE_ID)).toBeUndefined();
            expect(previewOnLiveDevice).toEqual(['written-unnamed']);
            expect(previewOnSelectedDevice).toEqual([]);
        });

        it('writes the same device in a preview and live when a store write moves the selection outside a batch', () => {
            seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
            setActiveYeastDevice(null);
            flushAutomergeStorageWrites();
            const tracks = trackStore.value;
            if (!tracks) {
                throw new Error('Expected seeded tracks');
            }
            const edit: YeastState = { processors: [processor('written-unnamed')], uiLevel: 1 };
            const select = { ...tracks, selectedTrackId: 'track-yeast-2' };

            const preview = createAutomergeStoragePreview(new Map([['root', document]]));
            let previewOnFirstDevice: string[] = [];
            let previewOnSecondDevice: string[] = [];
            try {
                preview.scope(() => {
                    trackStore.set(select);
                    yeastStore.set(edit);
                });
                previewOnFirstDevice = rackKeysInPreview(preview, DEVICE_ID);
                previewOnSecondDevice = rackKeysInPreview(preview, SECOND_DEVICE_ID);
            } finally {
                preview.release();
            }

            trackStore.set(select);
            yeastStore.set(edit);
            flushAutomergeStorageWrites();

            expect(Object.keys(persistedRackOrUndefined(DEVICE_ID) ?? {})).toEqual(previewOnFirstDevice);
            expect(Object.keys(persistedRackOrUndefined(SECOND_DEVICE_ID) ?? {})).toEqual(previewOnSecondDevice);
            expect(previewOnSecondDevice).toEqual(['written-unnamed']);
        });

        it('keeps the live conflict-merged slot for the next live write after a preview decodes an unconflicted one', () => {
            function slotWithRack(deviceId: string, processorId: string): TestDocument['yeast'] {
                return {
                    schemaVersion: 2,
                    racks: {
                        [deviceId]: {
                            schemaVersion: 1,
                            processors: {
                                [processorId]: { deleted: false, order: 0, value: processor(processorId) },
                            },
                        },
                    },
                };
            }
            seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
            setActiveYeastDevice(null);
            flushAutomergeStorageWrites();
            const left = change(clone(document), (draft) => {
                draft.yeast = slotWithRack(DEVICE_ID, 'on-a');
            });
            const right = change(clone(document), (draft) => {
                draft.yeast = slotWithRack(SECOND_DEVICE_ID, 'on-b');
            });
            const unconflicted = clone(left);
            document = merge(left, right);
            expect(getConflicts(document, 'yeast')).toBeDefined();
            yeastStore.hydrate();
            expect(yeastStore.value?.processors.map((entry) => entry.id)).toEqual(['on-a']);

            const preview = createAutomergeStoragePreview(new Map([['root', unconflicted]]));
            preview.scope(() => yeastStore.value);
            preview.release();
            yeastStore.set({ processors: [processor('on-a'), processor('added-on-a')], uiLevel: 1 });
            flushAutomergeStorageWrites();

            expect(Object.keys(persistedRack(DEVICE_ID)).sort()).toEqual(['added-on-a', 'on-a']);
            expect(Object.keys(persistedRack(SECOND_DEVICE_ID))).toEqual(['on-b']);
            expect(getConflicts(document, 'yeast')).toBeUndefined();
        });

        it('keeps the live decoded racks when the preview document holds none', () => {
            seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
            setActiveYeastDevice(null);
            yeastStore.set({ processors: [processor('base-on-a')], uiLevel: 1 });
            flushAutomergeStorageWrites();
            setActiveYeastDevice(SECOND_DEVICE_ID);
            yeastStore.set({ processors: [processor('base-on-b')], uiLevel: 1 });
            flushAutomergeStorageWrites();

            expect(
                readYeastInPreview((draft) => {
                    delete draft.yeast;
                })
            ).toEqual([]);

            expect(readYeastRack(DEVICE_ID).processors.map((entry) => entry.id)).toEqual(['base-on-a']);
            expect(readYeastRack(SECOND_DEVICE_ID).processors.map((entry) => entry.id)).toEqual(['base-on-b']);
            expect(readAllYeastRacks().map((rack) => rack.processors.length)).toEqual([1, 1]);
        });
    });

    it('keeps a processor added on one device out of the other device rack', () => {
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);

        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({ processors: [processor('proc-a')], uiLevel: 1 });

        // Switching devices is where a shared slot would bleed the edit
        // across: the second instance must open on an empty rack.
        setActiveYeastDevice(SECOND_DEVICE_ID);
        expect(yeastStore.value?.processors).toEqual([]);

        yeastStore.set({ processors: [processor('proc-b')], uiLevel: 1 });
        flushAutomergeStorageWrites();

        expect(Object.keys(persistedRack(DEVICE_ID))).toEqual(['proc-a']);
        expect(Object.keys(persistedRack(SECOND_DEVICE_ID))).toEqual(['proc-b']);
        expect(readYeastRack(DEVICE_ID).processors.map((entry) => entry.id)).toEqual(['proc-a']);
        expect(readYeastRack(SECOND_DEVICE_ID).processors.map((entry) => entry.id)).toEqual(['proc-b']);
    });

    it('keeps a reorder on one device out of the other device rack', () => {
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);

        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({ processors: [processor('a-1'), processor('a-2')], uiLevel: 1 });
        setActiveYeastDevice(SECOND_DEVICE_ID);
        yeastStore.set({ processors: [processor('b-1'), processor('b-2')], uiLevel: 1 });
        flushAutomergeStorageWrites();

        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({ processors: [processor('a-2'), processor('a-1')], uiLevel: 1 });
        flushAutomergeStorageWrites();

        expect(persistedRack(DEVICE_ID)['a-2']?.order).toBe(0);
        expect(persistedRack(DEVICE_ID)['a-1']?.order).toBe(1);
        expect(persistedRack(SECOND_DEVICE_ID)['b-1']?.order).toBe(0);
        expect(persistedRack(SECOND_DEVICE_ID)['b-2']?.order).toBe(1);
        expect(readYeastRack(DEVICE_ID).processors.map((entry) => entry.id)).toEqual(['a-2', 'a-1']);
        expect(readYeastRack(SECOND_DEVICE_ID).processors.map((entry) => entry.id)).toEqual(['b-1', 'b-2']);
    });

    it('keeps a bypass on one device out of the other device rack', () => {
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);

        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({ processors: [processor('a-1')], uiLevel: 1 });
        setActiveYeastDevice(SECOND_DEVICE_ID);
        yeastStore.set({ processors: [processor('b-1')], uiLevel: 1 });
        flushAutomergeStorageWrites();

        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({ processors: [processor('a-1', true)], uiLevel: 1 });
        flushAutomergeStorageWrites();

        expect(persistedRack(DEVICE_ID)['a-1']?.value.bypassed).toBe(true);
        expect(persistedRack(SECOND_DEVICE_ID)['b-1']?.value.bypassed).toBe(false);
        expect(readYeastRack(SECOND_DEVICE_ID).processors[0]?.bypassed).toBe(false);
    });

    it('migrates a legacy project-wide v1 slot to the first Yeast device only', () => {
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
        document = change(document, (draft) => {
            draft.yeast = {
                schemaVersion: 1,
                processors: {
                    'legacy-groove': {
                        deleted: false,
                        value: { id: 'legacy-groove', type: 'groove', name: 'Legacy groove', bypassed: false },
                    },
                },
            };
        });

        // The first instance opens with the shared rack attached…
        setActiveYeastDevice(DEVICE_ID);
        yeastStore.hydrate();
        expect(yeastStore.value?.processors.map((entry) => entry.id)).toEqual(['legacy-groove']);

        // …while the second instance reads an empty rack, never the shared one.
        expect(readYeastRack(SECOND_DEVICE_ID).processors).toEqual([]);

        // The first write through the first device materializes the rack under
        // exactly that device's key and restructures the slot to v2.
        yeastStore.set({ processors: [processor('legacy-groove')], uiLevel: 1 });
        flushAutomergeStorageWrites();

        const slot = document.yeast as { schemaVersion: number; racks: Record<string, unknown> };
        expect(slot.schemaVersion).toBe(2);
        expect(Object.keys(slot.racks)).toEqual([DEVICE_ID]);
        expect(Object.keys(persistedRack(DEVICE_ID))).toEqual(['legacy-groove']);
        expect(readYeastRack(SECOND_DEVICE_ID).processors).toEqual([]);
    });

    it('adopts the legacy rack by project order even when a later Yeast track is selected', () => {
        // Selection is concurrently-editable CRDT state: if it chose the
        // adoption target, two peers with divergent selections would each
        // adopt the parked rack under a different device id and the merged
        // document would carry it twice. The target is therefore project
        // order — identical on every peer — regardless of selection.
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
        trackStore.set({
            ...defaultTrackState,
            tracks: trackStore.value?.tracks ?? [],
            selectedTrackId: 'track-yeast-2',
        });
        // Distinct fixture from the sibling migration test above: the storage
        // layer's hydrate dedupe keys on the slot's serialized JSON, so two
        // byte-identical slots in sequence would leave the second hydrate a
        // no-op and the decode mirror stale.
        document = change(document, (draft) => {
            draft.yeast = {
                schemaVersion: 1,
                processors: {
                    'legacy-shared': {
                        deleted: false,
                        value: { id: 'legacy-shared', type: 'groove', name: 'Legacy shared', bypassed: false },
                    },
                },
            };
        });

        // The SELECTED second instance displays its own empty rack…
        setActiveYeastDevice(SECOND_DEVICE_ID);
        yeastStore.hydrate();
        expect(yeastStore.value?.processors).toEqual([]);

        // …while the project-order FIRST instance is the one that reads the
        // parked rack — selection does not move the adoption target.
        expect(readYeastRack(DEVICE_ID).processors.map((entry) => entry.id)).toEqual(['legacy-shared']);

        // A write through the selected second device must not adopt the
        // parked rack: it lands under the second device's key only.
        yeastStore.set({ processors: [processor('b-only')], uiLevel: 1 });
        flushAutomergeStorageWrites();
        const slot = document.yeast as {
            schemaVersion: number;
            racks: Record<string, { processors: Record<string, unknown> }>;
        };
        expect(Object.keys(slot.racks).sort()).toEqual([SECOND_DEVICE_ID, '__legacy_shared_rack__'].sort());
        expect(Object.keys(persistedRack(SECOND_DEVICE_ID))).toEqual(['b-only']);
        expect(persistedRack('__legacy_shared_rack__')['legacy-shared']?.value.params).toEqual({});

        // The first device's first write adopts the parked rack, exactly as
        // with selection on the first track.
        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({ processors: [processor('legacy-shared')], uiLevel: 1 });
        flushAutomergeStorageWrites();
        const adoptedSlot = document.yeast as { racks: Record<string, unknown> };
        expect(Object.keys(adoptedSlot.racks).sort()).toEqual([DEVICE_ID, SECOND_DEVICE_ID].sort());
        expect(Object.keys(persistedRack(DEVICE_ID))).toEqual(['legacy-shared']);
        expect(persistedRack(DEVICE_ID)['legacy-shared']?.value.bypassed).toBe(false);
    });

    it('lists a parked legacy rack once, under the first device that adopts it', () => {
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
        // A legacy single-rack slot with no rack stored for the first device: the parked rack the first
        // device adopts on hydrate.
        document = change(document, (draft) => {
            draft.yeast = {
                schemaVersion: 1,
                processors: {
                    'parked-groove': {
                        deleted: false,
                        value: { id: 'parked-groove', type: 'groove', name: 'Parked groove', bypassed: false },
                    },
                },
            };
        });
        yeastStore.hydrate();

        const entries = readAllYeastRackEntries();
        expect(entries.map((entry) => entry.deviceId)).toEqual([DEVICE_ID]);
        expect(entries[0]?.state.processors.map((entry) => entry.id)).toEqual(['parked-groove']);
        expect(readAllYeastRacks()).toHaveLength(1);
    });

    it('keeps listing a parked legacy rack beside a first device that already holds a rack while it has a pending write', () => {
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
        const storedProcessor = (id: string) => ({
            deleted: false,
            value: { id, type: 'groove', name: id, bypassed: false },
        });
        // A v2 slot whose first device already owns a rack, so a write to it adopts nothing, and a parked rack stays.
        document = change(document, (draft) => {
            draft.yeast = {
                schemaVersion: 2,
                racks: {
                    [DEVICE_ID]: { schemaVersion: 1, processors: { 'first-groove': storedProcessor('first-groove') } },
                    __legacy_shared_rack__: {
                        schemaVersion: 1,
                        processors: { 'parked-groove': storedProcessor('parked-groove') },
                    },
                },
            };
        });
        yeastStore.hydrate();
        setActiveYeastDevice(DEVICE_ID);

        // Left unflushed, so the first device has a pending write.
        yeastStore.set({ processors: [processor('first-groove'), processor('added-groove')], uiLevel: 1 });

        const listed = readAllYeastRackEntries().map((entry) => entry.deviceId);
        expect(listed.sort()).toEqual([DEVICE_ID, '__legacy_shared_rack__'].sort());
    });

    it('round-trips a custom arp pattern through the project CRDT document', () => {
        const pattern = [
            { ...defaultStep(), active: false, octaveOffset: -2 },
            { ...defaultStep(), stepType: 'tie' as const, velocity: 33, velocityOverride: true },
            { ...defaultStep(), gateMul: 0.4, ratchet: 3, probability: 0.5 },
        ];
        yeastStore.set({
            processors: [
                {
                    id: 'arp-1',
                    type: 'arpeggiator',
                    name: 'Arpeggiator',
                    bypassed: false,
                    params: withArpPatternParams({ mode: 7 }, pattern),
                },
            ],
            uiLevel: 3,
        });
        flushAutomergeStorageWrites();

        // Read the pattern back out of the document itself: the codec drops
        // every param value that is not a finite number, so this is the
        // assertion that the numeric encoding actually survives persistence.
        const persisted = (
            document.yeast as {
                racks: Record<string, { processors: Record<string, { value: { params?: Record<string, number> } }> }>;
            }
        ).racks[DEVICE_ID]!.processors['arp-1']!.value.params;
        expect(persisted?.mode).toBe(7);
        expect(decodeArpPatternParams(persisted)).toEqual(pattern);

        yeastStore.hydrate();
        expect(decodeArpPatternParams(yeastStore.value?.processors[0]?.params)).toEqual(pattern);
    });

    it('hydrates an arpeggiator saved without a pattern to the default pattern', () => {
        document = change(document, (draft) => {
            draft.yeast = {
                processors: [
                    {
                        id: 'legacy-arp',
                        type: 'arpeggiator',
                        name: 'Arpeggiator',
                        bypassed: false,
                        params: { mode: 7, rate_denom: 16 },
                    },
                ],
            };
        });

        yeastStore.hydrate();

        const hydrated = yeastStore.value?.processors[0];
        expect(hydrated?.params).toEqual({ mode: 7, rate_denom: 16 });
        expect(decodeArpPatternParams(hydrated?.params)).toEqual(createDefaultPattern(DEFAULT_ARP_PATTERN_LENGTH));
    });

    it('hydrates persisted processor identity before a pending reset can replace it', () => {
        document = change(document, (draft) => {
            draft.yeast = {
                processors: [{ id: 'persisted-groove', type: 'groove', name: 'Persisted groove', bypassed: false }],
            };
        });
        yeastStore.set({ processors: [], uiLevel: 4 });

        yeastStore.hydrate();
        expect(yeastStore.value).toEqual({
            processors: [{ id: 'persisted-groove', type: 'groove', name: 'Persisted groove', bypassed: false }],
            uiLevel: 4,
        });

        // The pending reset changed no rack, so its commit writes none: the persisted rack is neither
        // replaced nor migrated by a write that did not edit it.
        flushAutomergeStorageWrites();
        expect(document.yeast).toEqual({
            processors: [{ id: 'persisted-groove', type: 'groove', name: 'Persisted groove', bypassed: false }],
        });
        expect(document.yeast).not.toHaveProperty('uiLevel');
    });

    it('keeps the local UI level when project processor truth is hydrated', () => {
        yeastStore.set({ processors: [], uiLevel: 5 });

        hydrateYeastState({
            processors: [{ id: 'loaded-processor', type: 'groove', name: 'Loaded', bypassed: false }],
        });

        expect(yeastStore.value).toEqual({
            processors: [{ id: 'loaded-processor', type: 'groove', name: 'Loaded', bypassed: false }],
            uiLevel: 5,
        });
        flushAutomergeStorageWrites();
        expect(document.yeast).toMatchObject({
            schemaVersion: 2,
            racks: {
                [DEVICE_ID]: {
                    schemaVersion: 1,
                    processors: {
                        'loaded-processor': { deleted: false },
                    },
                },
            },
        });
        expect(document.yeast).not.toHaveProperty('uiLevel');
    });

    it('restores the committed rack when a document validator rejects a rack write', () => {
        yeastStore.set({ processors: [processor('saved')], uiLevel: 1 });
        flushAutomergeStorageWrites();

        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            yeastStore.set({ processors: [processor('rejected')], uiLevel: 1 });
        });
        transaction.validateDocument('root', () => 'reject commit');

        expect(() => transaction.commit()).toThrow('reject commit');
        transaction.abort();

        expect(Object.keys(persistedRack(DEVICE_ID))).toEqual(['saved']);
        expect(yeastStore.value?.processors.map((entry) => entry.id)).toEqual(['saved']);
        expect(readYeastRack(DEVICE_ID).processors.map((entry) => entry.id)).toEqual(['saved']);

        yeastStore.set({ processors: [processor('saved'), processor('after')], uiLevel: 1 });
        flushAutomergeStorageWrites();

        expect(Object.keys(persistedRack(DEVICE_ID)).sort()).toEqual(['after', 'saved']);
        expect(yeastStore.value?.processors.map((entry) => entry.id)).toEqual(['saved', 'after']);
    });

    it('invalidates the hydrate dedupe when abort re-decoding adopts a peer move on another device', () => {
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
        yeastStore.set({ processors: [processor('chord-a')], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(SECOND_DEVICE_ID);
        yeastStore.set({ processors: [processor('arp-b')], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(DEVICE_ID);

        const notifications: unknown[] = [];
        const unsubscribe = yeastStore.subscribe(() => notifications.push(yeastStore.value));
        const beforeEstablish = notifications.length;
        yeastStore.hydrate();
        expect(notifications.length - beforeEstablish).toBe(1);
        expect(readYeastRack(SECOND_DEVICE_ID).processors.map((entry) => entry.id)).toEqual(['arp-b']);

        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            yeastStore.set({ processors: [processor('chord-a'), processor('pending-a')], uiLevel: 1 });
        });

        const beforePeerMove = document;
        document = change(document, (draft) => {
            const slot = (
                draft as unknown as {
                    yeast: { racks: Record<string, { processors: Record<string, unknown> }> };
                }
            ).yeast;
            const rack = slot.racks[SECOND_DEVICE_ID];
            if (!rack) {
                throw new Error('Expected the second device rack');
            }
            rack.processors['peer-b'] = {
                deleted: false,
                order: 1,
                value: { id: 'peer-b', type: 'groove', name: 'peer-b', bypassed: false },
            };
        });

        transaction.abort();
        expect(yeastStore.value?.processors.map((entry) => entry.id)).toEqual(['chord-a']);

        document = beforePeerMove;
        const beforeRevert = notifications.length;
        yeastStore.hydrate();

        expect(readYeastRack(SECOND_DEVICE_ID).processors.map((entry) => entry.id)).toEqual(['arp-b']);
        expect(notifications.length - beforeRevert).toBe(1);
        unsubscribe();
    });

    it('re-projects the viewed rack after a deferred baseline and a device round-trip', () => {
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({ processors: [processor('chord-a')], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(SECOND_DEVICE_ID);
        yeastStore.set({ processors: [processor('arp-b')], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(DEVICE_ID);

        configureAutomergeStoragePort(null);
        yeastStore.set({ processors: [processor('chord-a'), processor('deferred-a')], uiLevel: 1 });
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort({
            getDoc: () => document,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                document = change(document, (draft) => changeFn(draft as unknown as Record<string, unknown>));
            },
        });

        setActiveYeastDevice(SECOND_DEVICE_ID);
        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            yeastStore.set({ processors: [processor('arp-b'), processor('pending-b')], uiLevel: 1 });
        });
        setActiveYeastDevice(DEVICE_ID);
        transaction.abort();

        expect(yeastStore.value?.processors.map((entry) => entry.id)).toEqual(['chord-a']);
        expect(readYeastRack(DEVICE_ID).processors.map((entry) => entry.id)).toEqual(['chord-a']);
        expect(readYeastRack(SECOND_DEVICE_ID).processors.map((entry) => entry.id)).toEqual(['arp-b']);
    });

    it('retires a deferred baseline when the view switches while a scoped write is pending', () => {
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({ processors: [processor('chord-a')], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(SECOND_DEVICE_ID);
        yeastStore.set({ processors: [processor('arp-b')], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(DEVICE_ID);

        configureAutomergeStoragePort(null);
        yeastStore.set({ processors: [processor('chord-a'), processor('deferred-a')], uiLevel: 1 });
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort({
            getDoc: () => document,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                document = change(document, (draft) => changeFn(draft as unknown as Record<string, unknown>));
            },
        });

        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            yeastStore.set({ processors: [processor('chord-a'), processor('pending-a')], uiLevel: 1 });
        });
        setActiveYeastDevice(SECOND_DEVICE_ID);
        transaction.abort();

        expect(yeastStore.value?.processors.map((entry) => entry.id)).toEqual(['arp-b']);
        expect(readYeastRack(SECOND_DEVICE_ID).processors.map((entry) => entry.id)).toEqual(['arp-b']);
        expect(readYeastRack(DEVICE_ID).processors.map((entry) => entry.id)).toEqual(['chord-a']);
    });

    it('drops an aborted non-active edit from the surviving pending view after a switch', () => {
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('chord-a', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(SECOND_DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('arp-b', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();

        const active = runWithAutomergeStorageTransaction(undefined, () => {
            yeastStore.set({ processors: [ratedProcessor('arp-b', 10)], uiLevel: 1 });
        });
        const other = runWithAutomergeStorageTransaction(undefined, () => {
            writeYeastRackForDevice(DEVICE_ID, [ratedProcessor('chord-a', 8), ratedProcessor('ghost-a', 3)]);
        });

        setActiveYeastDevice(DEVICE_ID);
        expect(yeastStore.value?.processors.map((entry) => entry.id)).toContain('ghost-a');

        other.abort();
        const idsAfterAbort = yeastStore.value?.processors.map((entry) => entry.id);
        active.abort();

        expect(idsAfterAbort).toEqual(['chord-a']);
        expect(yeastStore.value?.processors.map((entry) => entry.id)).toEqual(['chord-a']);
    });

    it('keeps a peer change on the newly viewed rack after a reprojected pending aborts', () => {
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('chord-a', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(SECOND_DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('arp-b', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(DEVICE_ID);

        const first = runWithAutomergeStorageTransaction(undefined, () => {
            yeastStore.set({ processors: [ratedProcessor('chord-a', 10)], uiLevel: 1 });
        });
        const second = runWithAutomergeStorageTransaction(undefined, () => {
            yeastStore.set({ processors: [ratedProcessor('chord-a', 12)], uiLevel: 1 });
        });

        setActiveYeastDevice(SECOND_DEVICE_ID);
        expect(yeastStore.value?.processors.map((entry) => entry.id)).toEqual(['arp-b']);

        second.abort();
        expect(yeastStore.value?.processors.map((entry) => entry.id)).toEqual(['arp-b']);

        document = change(document, (draft) => {
            const slot = draft.yeast as {
                racks: Record<string, { processors: Record<string, { value: { params: Record<string, number> } }> }>;
            };
            const rack = slot.racks[SECOND_DEVICE_ID];
            if (!rack) {
                throw new Error('Expected the second device rack');
            }
            const arp = rack.processors['arp-b'];
            if (!arp) {
                throw new Error('Expected the second device processor');
            }
            arp.value.params.rate_denom = 99;
        });

        yeastStore.hydrate();
        const rate = yeastStore.value?.processors.find((entry) => entry.id === 'arp-b')?.params?.rate_denom;
        first.abort();

        expect(rate).toBe(99);
    });

    it('keeps a hydrated peer processor when another pending aborts', () => {
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('chord-a', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(SECOND_DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('arp-b', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(DEVICE_ID);

        const first = runWithAutomergeStorageTransaction(undefined, () => {
            yeastStore.set({ processors: [ratedProcessor('chord-a', 10)], uiLevel: 1 });
        });
        expect(yeastStore.value?.processors.map((entry) => entry.id)).toEqual(['chord-a']);

        document = change(document, (draft) => {
            const slot = draft.yeast as {
                racks: Record<string, { processors: Record<string, unknown> }>;
            };
            const rack = slot.racks[DEVICE_ID];
            if (!rack) {
                throw new Error('Expected the first device rack');
            }
            rack.processors['peer-a'] = {
                deleted: false,
                order: 1,
                value: ratedProcessor('peer-a', 3),
            };
        });
        yeastStore.hydrate();
        expect(yeastStore.value?.processors.map((entry) => entry.id).toSorted()).toEqual(['chord-a', 'peer-a']);

        const second = runWithAutomergeStorageTransaction(undefined, () => {
            yeastStore.set({
                processors: [ratedProcessor('chord-a', 12), ratedProcessor('peer-a', 3)],
                uiLevel: 1,
            });
        });
        second.abort();

        expect(yeastStore.value?.processors.map((entry) => entry.id).toSorted()).toEqual(['chord-a', 'peer-a']);
        expect(
            readYeastRack(DEVICE_ID)
                .processors.map((entry) => entry.id)
                .toSorted()
        ).toEqual(['chord-a', 'peer-a']);
        expect(yeastStore.value?.processors.find((entry) => entry.id === 'chord-a')?.params?.rate_denom).toBe(10);

        first.abort();
    });

    it('keeps a pending edit on the viewed device through an action-scoped switch', () => {
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('chord-a', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(SECOND_DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('arp-b', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(DEVICE_ID);

        // An unscoped pending edit is visible to the action-scoped switch; another owner's is not.
        yeastStore.set({ processors: [ratedProcessor('chord-a', 10)], uiLevel: 1 });
        expect(yeastStore.value?.processors).toEqual([ratedProcessor('chord-a', 10)]);

        setActiveYeastDevice(SECOND_DEVICE_ID);
        const newer = runWithAutomergeStorageTransaction(undefined, () => {
            yeastStore.set({ processors: [ratedProcessor('arp-b', 12)], uiLevel: 1 });
        });

        const switchTx = runWithAutomergeStorageTransaction(undefined, () => {
            setActiveYeastDevice(DEVICE_ID);
        });
        switchTx.commit();

        expect(yeastStore.value?.processors).toEqual([ratedProcessor('chord-a', 10)]);
        expect(readYeastRack(DEVICE_ID).processors).toEqual([ratedProcessor('chord-a', 10)]);

        newer.commit();
        expect(yeastStore.value?.processors).toEqual([ratedProcessor('chord-a', 10)]);

        flushAutomergeStorageWrites();
    });

    it('reads a peer processor from a non-viewed rack after an abort re-decode', () => {
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('chord-a', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(SECOND_DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('arp-b', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(DEVICE_ID);

        const older = runWithAutomergeStorageTransaction(undefined, () => {
            yeastStore.set({ processors: [ratedProcessor('chord-a', 10)], uiLevel: 1 });
        });
        setActiveYeastDevice(SECOND_DEVICE_ID);
        const newer = runWithAutomergeStorageTransaction(undefined, () => {
            yeastStore.set({ processors: [ratedProcessor('arp-b', 12)], uiLevel: 1 });
        });

        addPeerProcessor(DEVICE_ID, 'peer-a', 3);
        yeastStore.hydrate();

        newer.abort();

        expect(
            readYeastRack(DEVICE_ID)
                .processors.map((entry) => entry.id)
                .toSorted()
        ).toEqual(['chord-a', 'peer-a']);
        expect(readYeastRack(DEVICE_ID).processors.find((entry) => entry.id === 'chord-a')?.params?.rate_denom).toBe(
            10
        );

        older.abort();
    });

    it('shows hydrated peer processors beside a surviving edit after switching back', () => {
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('chord-a', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(SECOND_DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('arp-b', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(DEVICE_ID);

        const pending = runWithAutomergeStorageTransaction(undefined, () => {
            yeastStore.set({ processors: [ratedProcessor('chord-a', 10)], uiLevel: 1 });
        });

        setActiveYeastDevice(SECOND_DEVICE_ID);
        addPeerProcessor(DEVICE_ID, 'peer-a', 3);
        yeastStore.hydrate();
        setActiveYeastDevice(DEVICE_ID);

        expect(
            readYeastRack(DEVICE_ID)
                .processors.map((entry) => entry.id)
                .toSorted()
        ).toEqual(['chord-a', 'peer-a']);
        expect(yeastStore.value?.processors.map((entry) => entry.id).toSorted()).toEqual(['chord-a', 'peer-a']);
        expect(yeastStore.value?.processors.find((entry) => entry.id === 'chord-a')?.params?.rate_denom).toBe(10);

        pending.abort();
    });

    it('keeps both additions from two sets in one transaction after switching away and back', () => {
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('chord-a', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(SECOND_DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('arp-b', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(DEVICE_ID);

        const pending = runWithAutomergeStorageTransaction(undefined, () => {
            yeastStore.set({
                processors: [ratedProcessor('chord-a', 8), ratedProcessor('added-a', 3)],
                uiLevel: 1,
            });
            yeastStore.set({
                processors: [ratedProcessor('chord-a', 8), ratedProcessor('added-a', 3), ratedProcessor('added-a2', 4)],
                uiLevel: 1,
            });
        });

        setActiveYeastDevice(SECOND_DEVICE_ID);
        expect(readYeastRack(DEVICE_ID).processors.map((entry) => entry.id)).toEqual([
            'chord-a',
            'added-a',
            'added-a2',
        ]);

        setActiveYeastDevice(DEVICE_ID);
        expect(yeastStore.value?.processors.map((entry) => entry.id)).toEqual(['chord-a', 'added-a', 'added-a2']);

        pending.abort();
    });

    it('keeps both owners pending additions across a switch', () => {
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('chord-a', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(SECOND_DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('arp-b', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(DEVICE_ID);

        const first = runWithAutomergeStorageTransaction(undefined, () => {
            yeastStore.set({
                processors: [ratedProcessor('chord-a', 8), ratedProcessor('added-a', 3)],
                uiLevel: 1,
            });
        });
        const second = runWithAutomergeStorageTransaction(undefined, () => {
            yeastStore.set({
                processors: [ratedProcessor('chord-a', 8), ratedProcessor('added-a', 3), ratedProcessor('added-a2', 4)],
                uiLevel: 1,
            });
        });

        setActiveYeastDevice(SECOND_DEVICE_ID);
        setActiveYeastDevice(DEVICE_ID);
        expect(yeastStore.value?.processors.map((entry) => entry.id)).toEqual(['chord-a', 'added-a', 'added-a2']);

        second.abort();
        first.abort();
    });

    it('drops the aborted addition from the view when the surviving owner commits', () => {
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('chord-a', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(SECOND_DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('arp-b', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(DEVICE_ID);

        const first = runWithAutomergeStorageTransaction(undefined, () => {
            yeastStore.set({
                processors: [ratedProcessor('chord-a', 8), ratedProcessor('added-a', 3)],
                uiLevel: 1,
            });
        });
        const second = runWithAutomergeStorageTransaction(undefined, () => {
            yeastStore.set({
                processors: [ratedProcessor('chord-a', 8), ratedProcessor('added-a', 3), ratedProcessor('added-a2', 4)],
                uiLevel: 1,
            });
        });

        first.abort();
        expect(yeastStore.value?.processors.map((entry) => entry.id)).toEqual(['chord-a', 'added-a', 'added-a2']);
        second.commit();
        flushAutomergeStorageWrites();

        expect(yeastStore.value?.processors.map((entry) => entry.id)).toEqual(['chord-a', 'added-a2']);
        expect(readYeastRack(DEVICE_ID).processors.map((entry) => entry.id)).toEqual(['chord-a', 'added-a2']);
        expect(alivePersistedIds(DEVICE_ID)).toEqual(['added-a2', 'chord-a']);
    });

    it('keeps a peer-added processor when a set commits after a hydrate', () => {
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('chord-a', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();

        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            yeastStore.set({ processors: [ratedProcessor('chord-a', 10)], uiLevel: 1 });
        });
        addPeerProcessor(DEVICE_ID, 'peer-a', 3);
        yeastStore.hydrate();
        transaction.scope(() => {
            yeastStore.set({
                processors: [ratedProcessor('chord-a', 12), ratedProcessor('peer-a', 3)],
                uiLevel: 1,
            });
        });
        transaction.commit();
        flushAutomergeStorageWrites();

        expect(yeastStore.value?.processors.map((entry) => entry.id).toSorted()).toEqual(['chord-a', 'peer-a']);
        expect(alivePersistedIds(DEVICE_ID)).toEqual(['chord-a', 'peer-a']);
    });

    it('keeps both pending sets over a peer-added processor after a hydrate', () => {
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('chord-a', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();

        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            yeastStore.set({ processors: [ratedProcessor('chord-a', 10)], uiLevel: 1 });
        });
        addPeerProcessor(DEVICE_ID, 'peer-a', 3);
        yeastStore.hydrate();

        transaction.scope(() => {
            yeastStore.set({
                processors: [ratedProcessor('chord-a', 10), ratedProcessor('peer-a', 3)],
                uiLevel: 1,
            });
            yeastStore.set({
                processors: [ratedProcessor('chord-a', 12), ratedProcessor('peer-a', 3)],
                uiLevel: 1,
            });
        });
        transaction.commit();
        flushAutomergeStorageWrites();

        expect(yeastStore.value?.processors.map((entry) => entry.id).toSorted()).toEqual(['chord-a', 'peer-a']);
        expect(alivePersistedIds(DEVICE_ID)).toEqual(['chord-a', 'peer-a']);
    });

    it('keeps a peer deletion deleted when both pending sets commit after a hydrate', () => {
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('chord-a', 8), ratedProcessor('peer-a', 3)], uiLevel: 1 });
        flushAutomergeStorageWrites();

        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            yeastStore.set({
                processors: [ratedProcessor('chord-a', 10), ratedProcessor('peer-a', 3)],
                uiLevel: 1,
            });
        });
        removePeerProcessor(DEVICE_ID, 'peer-a');
        yeastStore.hydrate();

        transaction.scope(() => {
            yeastStore.set({ processors: [ratedProcessor('chord-a', 10)], uiLevel: 1 });
            yeastStore.set({ processors: [ratedProcessor('chord-a', 12)], uiLevel: 1 });
        });
        transaction.commit();
        flushAutomergeStorageWrites();

        expect(yeastStore.value?.processors.map((entry) => entry.id).toSorted()).toEqual(['chord-a']);
        expect(alivePersistedIds(DEVICE_ID)).toEqual(['chord-a']);
    });

    it('keeps a later peer rate update across a switch and commit', () => {
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('chord-a', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(SECOND_DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('arp-b', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(DEVICE_ID);

        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            yeastStore.set({ processors: [ratedProcessor('chord-a', 10)], uiLevel: 1 });
        });
        addPeerProcessor(DEVICE_ID, 'peer-a', 3);
        yeastStore.hydrate();
        transaction.scope(() => {
            yeastStore.set({
                processors: [ratedProcessor('chord-a', 12), ratedProcessor('peer-a', 3)],
                uiLevel: 1,
            });
        });
        setPeerRate(DEVICE_ID, 'peer-a', 99);
        yeastStore.hydrate();

        setActiveYeastDevice(SECOND_DEVICE_ID);
        setActiveYeastDevice(DEVICE_ID);
        expect(yeastStore.value?.processors.find((entry) => entry.id === 'peer-a')?.params?.rate_denom).toBe(99);

        transaction.commit();
        flushAutomergeStorageWrites();
        expect(persistedRack(DEVICE_ID)['peer-a']?.value.params?.rate_denom).toBe(99);
    });

    it('keeps a later peer deletion across a switch and commit', () => {
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('chord-a', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(SECOND_DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('arp-b', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(DEVICE_ID);

        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            yeastStore.set({
                processors: [ratedProcessor('chord-a', 10), ratedProcessor('peer-a', 3)],
                uiLevel: 1,
            });
        });
        addPeerProcessor(DEVICE_ID, 'peer-a', 3);
        yeastStore.hydrate();
        transaction.scope(() => {
            yeastStore.set({
                processors: [ratedProcessor('chord-a', 12), ratedProcessor('peer-a', 3)],
                uiLevel: 1,
            });
        });
        setPeerRate(DEVICE_ID, 'peer-a', 99);
        yeastStore.hydrate();
        removePeerProcessor(DEVICE_ID, 'peer-a');
        yeastStore.hydrate();

        setActiveYeastDevice(SECOND_DEVICE_ID);
        setActiveYeastDevice(DEVICE_ID);
        expect(yeastStore.value?.processors.map((entry) => entry.id).toSorted()).toEqual(['chord-a']);

        transaction.commit();
        flushAutomergeStorageWrites();
        expect(alivePersistedIds(DEVICE_ID)).toEqual(['chord-a']);
    });

    it('shows both owners pending additions after switching to their non-active device', () => {
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({ processors: [processor('chord-a')], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(SECOND_DEVICE_ID);
        yeastStore.set({ processors: [processor('base')], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(DEVICE_ID);

        const first = runWithAutomergeStorageTransaction(undefined, () => {
            writeYeastRackForDevice(SECOND_DEVICE_ID, [processor('base'), processor('first')]);
        });
        const second = runWithAutomergeStorageTransaction(undefined, () => {
            writeYeastRackForDevice(SECOND_DEVICE_ID, [processor('base'), processor('second')]);
        });

        setActiveYeastDevice(SECOND_DEVICE_ID);
        expect(yeastStore.value?.processors.map((entry) => entry.id).toSorted()).toEqual(['base', 'first', 'second']);

        first.commit();
        second.commit();
        flushAutomergeStorageWrites();
        expect(alivePersistedIds(SECOND_DEVICE_ID)).toEqual(['base', 'first', 'second']);
        expect(yeastStore.value?.processors.map((entry) => entry.id).toSorted()).toEqual(['base', 'first', 'second']);
    });

    it('does not show another owner pending rack edit after a switch inside a transaction', () => {
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({ processors: [processor('chord-a')], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(SECOND_DEVICE_ID);
        yeastStore.set({ processors: [processor('arp-b')], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(DEVICE_ID);

        const first = runWithAutomergeStorageTransaction(undefined, () => {
            writeYeastRackForDevice(SECOND_DEVICE_ID, [processor('arp-b'), processor('first-uncommitted')]);
        });
        let seenAfterSwitch: string[] = [];
        let readSingleRack: string[] = [];
        const second = runWithAutomergeStorageTransaction(undefined, () => {
            setActiveYeastDevice(SECOND_DEVICE_ID);
            seenAfterSwitch = yeastStore.value?.processors.map((entry) => entry.id) ?? [];
            readSingleRack = readYeastRack(SECOND_DEVICE_ID).processors.map((entry) => entry.id);
        });

        second.scope(() => {
            const current = yeastStore.value?.processors ?? [];
            yeastStore.set({
                processors: [...current, processor('second-owned')],
                uiLevel: 1,
            });
        });
        first.abort();
        second.commit();
        flushAutomergeStorageWrites();

        expect(seenAfterSwitch.toSorted()).toEqual(['arp-b']);
        expect(readSingleRack.toSorted()).toEqual(['arp-b']);
        expect(alivePersistedIds(SECOND_DEVICE_ID)).toEqual(['arp-b', 'second-owned']);
    });

    it('rebases a multi-device pending journal on the projected device base after hydration', () => {
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('chord-a', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(SECOND_DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('arp-b', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(DEVICE_ID);

        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            yeastStore.set({
                processors: [ratedProcessor('chord-a', 8), ratedProcessor('added-a', 3)],
                uiLevel: 1,
            });
            setActiveYeastDevice(SECOND_DEVICE_ID);
            yeastStore.set({
                processors: [ratedProcessor('arp-b', 8), ratedProcessor('added-b', 4)],
                uiLevel: 1,
            });
        });
        setPeerRate(SECOND_DEVICE_ID, 'arp-b', 99);
        yeastStore.hydrate();
        expect(yeastStore.value?.processors.find((entry) => entry.id === 'arp-b')?.params?.rate_denom).toBe(99);

        transaction.scope(() => {
            yeastStore.set({
                processors: (yeastStore.value?.processors ?? []).map((entry) =>
                    entry.id === 'added-b' ? ratedProcessor('added-b', 5) : entry
                ),
                uiLevel: 1,
            });
        });
        transaction.commit();
        flushAutomergeStorageWrites();

        expect(persistedRack(SECOND_DEVICE_ID)['arp-b']?.value.params?.rate_denom).toBe(99);
        expect(yeastStore.value?.processors.find((entry) => entry.id === 'arp-b')?.params?.rate_denom).toBe(99);
    });

    it('reads both pending additions for a non-active device without switching to it', () => {
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('chord-a', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(SECOND_DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('arp-b', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(DEVICE_ID);

        const first = runWithAutomergeStorageTransaction(undefined, () => {
            writeYeastRackForDevice(SECOND_DEVICE_ID, [ratedProcessor('arp-b', 8), ratedProcessor('first-b', 1)]);
        });
        const second = runWithAutomergeStorageTransaction(undefined, () => {
            writeYeastRackForDevice(SECOND_DEVICE_ID, [ratedProcessor('arp-b', 8), ratedProcessor('second-b', 2)]);
        });

        expect(
            readYeastRack(SECOND_DEVICE_ID)
                .processors.map((entry) => entry.id)
                .toSorted()
        ).toEqual(['arp-b', 'first-b', 'second-b']);
        first.abort();
        second.abort();
    });

    it('shows mixed active and device-targeted pending additions after switching away and back', () => {
        seedYeastDevices(DEVICE_ID, SECOND_DEVICE_ID);
        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('chord-a', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(SECOND_DEVICE_ID);
        yeastStore.set({ processors: [ratedProcessor('arp-b', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();

        const first = runWithAutomergeStorageTransaction(undefined, () => {
            yeastStore.set({
                processors: [ratedProcessor('arp-b', 8), ratedProcessor('active-added', 1)],
                uiLevel: 1,
            });
        });
        const second = runWithAutomergeStorageTransaction(undefined, () => {
            writeYeastRackForDevice(SECOND_DEVICE_ID, [ratedProcessor('arp-b', 8), ratedProcessor('device-added', 2)]);
        });

        setActiveYeastDevice(DEVICE_ID);
        setActiveYeastDevice(SECOND_DEVICE_ID);
        const expected = ['active-added', 'arp-b', 'device-added'];
        expect(yeastStore.value?.processors.map((entry) => entry.id).toSorted()).toEqual(expected);
        expect(
            readYeastRack(SECOND_DEVICE_ID)
                .processors.map((entry) => entry.id)
                .toSorted()
        ).toEqual(expected);

        second.commit();
        first.commit();
        flushAutomergeStorageWrites();
        expect(alivePersistedIds(SECOND_DEVICE_ID)).toEqual(expected);
        expect(yeastStore.value?.processors.map((entry) => entry.id).toSorted()).toEqual(expected);
    });
});
