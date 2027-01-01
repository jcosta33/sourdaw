import { change, clone, from, getConflicts, merge, type Doc } from '@automerge/automerge';
import { afterEach, describe, expect, it } from 'vitest';

import { areStoreNotificationsDeferred } from '#/infra/store/createStore';
import {
    configureAutomergeStoragePort,
    createAutomergeStoragePreview,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';

import { type YeastProcessorInfo, type YeastState } from '../../models/YeastState';
import { createYeastAutomergeStorage } from '../yeastAutomergeStorage';
import { LEGACY_SHARED_RACK_DEVICE_ID } from '../yeastRackSlotFormat';

type RootDocument = { yeast?: unknown };
type TestPort = NonNullable<Parameters<typeof configureAutomergeStoragePort>[0]>;

function createProcessor(id: string, overrides: Partial<YeastProcessorInfo> = {}): YeastProcessorInfo {
    return { id, type: 'groove', name: id, bypassed: false, ...overrides };
}

function createState(processors: YeastProcessorInfo[]): YeastState {
    return { processors, uiLevel: 1 };
}

function processorIds(state: YeastState | null | undefined): string[] {
    return state?.processors.map((processor) => processor.id) ?? [];
}

function createPeer(initialDoc: Doc<RootDocument>): {
    getDoc: () => Doc<RootDocument>;
    replaceDoc: (doc: Doc<RootDocument>) => void;
    port: TestPort;
} {
    let doc = initialDoc;
    return {
        getDoc: () => doc,
        replaceDoc: (nextDoc) => {
            doc = nextDoc;
        },
        port: {
            getDoc: () => doc,
            getSemanticMessage: () => undefined,
            hasDoc: (docId) => docId === 'root',
            mutateDoc: ({ changeFn }) => {
                doc = change(doc, (draft) => changeFn(draft as unknown as Record<string, unknown>));
            },
        },
    };
}

function createDeviceView(options: { activeDeviceId: string; firstDeviceId: string }) {
    let localState: YeastState | null = null;
    let activeDeviceId = options.activeDeviceId;
    const view = createYeastAutomergeStorage({
        getLocalState: () => localState,
        getActiveDeviceId: () => activeDeviceId,
        isActiveDeviceChangeDeferred: areStoreNotificationsDeferred,
        resolveFirstYeastDeviceId: () => options.firstDeviceId,
    });
    return {
        storage: view.storage,
        get: () => view.storage.get(),
        hydrate: () => {
            const hydrated = view.storage.hydrate?.() ?? false;
            localState = view.storage.get();
            return hydrated;
        },
        set: (state: YeastState) => {
            localState = state;
            view.storage.set(state);
        },
        setActiveDevice: (deviceId: string) => {
            activeDeviceId = deviceId;
            view.setActiveDevice(deviceId);
            localState = view.storage.get();
        },
        readRack: (deviceId: string) => view.readRack(deviceId),
        listRackDeviceIds: () => view.listRackDeviceIds(),
        flushPending: () => {
            view.flushPendingRackWrite();
        },
    };
}

function createV2Baseline(deviceId: string, processors: YeastProcessorInfo[]): Doc<RootDocument> {
    const peer = createPeer(from<RootDocument>({}));
    const view = createDeviceView({ activeDeviceId: deviceId, firstDeviceId: deviceId });
    configureAutomergeStoragePort(peer.port);
    view.set(createState(processors));
    flushAutomergeStorageWrites();
    return peer.getDoc();
}

function createV1LegacyDoc(processors: readonly YeastProcessorInfo[]): Doc<RootDocument> {
    return change(from<RootDocument>({}), (draft) => {
        draft.yeast = {
            schemaVersion: 1,
            processors: Object.fromEntries(
                processors.map((processor) => [processor.id, { deleted: false, value: structuredClone(processor) }])
            ),
        };
    });
}

function createPreV1LegacyDoc(processors: readonly YeastProcessorInfo[]): Doc<RootDocument> {
    return change(from<RootDocument>({}), (draft) => {
        draft.yeast = {
            processors: processors.map((processor) => structuredClone(processor)),
        };
    });
}

function getSlotRacks(doc: Doc<RootDocument>): Record<string, unknown> {
    return (doc.yeast as { racks: Record<string, unknown> }).racks;
}

function bothMergeDirections(left: Doc<RootDocument>, right: Doc<RootDocument>): Doc<RootDocument>[] {
    return [merge(clone(left), clone(right)), merge(clone(right), clone(left))];
}

describe('Yeast concurrent slot migration and rack creation (#8641)', () => {
    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
    });

    it('merges concurrent racks[deviceId] creation on an existing v2 slot and clears the nested conflict on write', () => {
        const baseline = createV2Baseline('device-0', [createProcessor('base', { params: { swing: 0.25 } })]);

        const peerA = createPeer(clone(baseline));
        const viewA = createDeviceView({ activeDeviceId: 'device-0', firstDeviceId: 'device-0' });
        configureAutomergeStoragePort(peerA.port);
        viewA.hydrate();
        viewA.set(createState([createProcessor('base', { name: 'Base A', params: { swing: 0.25 } })]));
        flushAutomergeStorageWrites();
        viewA.setActiveDevice('device-1');
        viewA.set(createState([createProcessor('left')]));
        flushAutomergeStorageWrites();

        const peerB = createPeer(clone(baseline));
        const viewB = createDeviceView({ activeDeviceId: 'device-0', firstDeviceId: 'device-0' });
        configureAutomergeStoragePort(peerB.port);
        viewB.hydrate();
        viewB.set(createState([createProcessor('base', { bypassed: true, params: { swing: 0.25 } })]));
        flushAutomergeStorageWrites();
        viewB.setActiveDevice('device-1');
        viewB.set(createState([createProcessor('right')]));
        flushAutomergeStorageWrites();

        for (const mergedDoc of bothMergeDirections(peerA.getDoc(), peerB.getDoc())) {
            const mergedPeer = createPeer(mergedDoc);
            const mergedView = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-0' });
            configureAutomergeStoragePort(mergedPeer.port);

            expect(mergedView.hydrate()).toBe(true);
            expect(processorIds(mergedView.get())).toEqual(['left', 'right']);
            expect(processorIds(mergedView.readRack('device-1'))).toEqual(['left', 'right']);
            expect(mergedView.readRack('device-0').processors).toEqual([
                createProcessor('base', { name: 'Base A', bypassed: true, params: { swing: 0.25 } }),
            ]);

            const existingProcessors = mergedView.get()?.processors ?? [];
            const nextProcessors = [...existingProcessors, createProcessor('after')];
            mergedView.set(createState(nextProcessors));
            flushAutomergeStorageWrites();

            expect(getConflicts(mergedPeer.getDoc(), 'yeast')).toBeUndefined();
            expect(getConflicts(getSlotRacks(mergedPeer.getDoc()), 'device-1')).toBeUndefined();

            const readerPeer = createPeer(clone(mergedPeer.getDoc()));
            const readerView = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-0' });
            configureAutomergeStoragePort(readerPeer.port);
            expect(readerView.hydrate()).toBe(true);
            expect(processorIds(readerView.get())).toEqual(['left', 'right', 'after']);
            expect(readerView.readRack('device-0').processors).toEqual([
                createProcessor('base', { name: 'Base A', bypassed: true, params: { swing: 0.25 } }),
            ]);
        }
    });

    it('converges identically across both merge directions when concurrently created racks share a processor id', () => {
        const baseline = createV2Baseline('device-0', [createProcessor('base')]);

        const peerA = createPeer(clone(baseline));
        const viewA = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-0' });
        configureAutomergeStoragePort(peerA.port);
        viewA.hydrate();
        viewA.set(
            createState([createProcessor('shared', { name: 'Shared A', params: { rate: 1 } }), createProcessor('left')])
        );
        flushAutomergeStorageWrites();

        const peerB = createPeer(clone(baseline));
        const viewB = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-0' });
        configureAutomergeStoragePort(peerB.port);
        viewB.hydrate();
        viewB.set(
            createState([
                createProcessor('shared', { name: 'Shared B', params: { rate: 2 } }),
                createProcessor('right'),
            ])
        );
        flushAutomergeStorageWrites();

        const [forward, backward] = bothMergeDirections(peerA.getDoc(), peerB.getDoc()).map((mergedDoc) => {
            const mergedPeer = createPeer(mergedDoc);
            const mergedView = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-0' });
            configureAutomergeStoragePort(mergedPeer.port);
            expect(mergedView.hydrate()).toBe(true);
            return mergedView.get()?.processors ?? [];
        });

        expect(forward).toEqual(backward);
        expect(forward?.map((processor) => processor.id)).toEqual(['shared', 'left', 'right']);
    });

    it('does not short-circuit hydrate on lastHydratedJson when the local peer won LWW on nested rack creation', () => {
        const baseline = createV2Baseline('device-0', [createProcessor('base')]);

        const peerA = createPeer(clone(baseline));
        const viewA = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-0' });
        configureAutomergeStoragePort(peerA.port);
        viewA.hydrate();
        viewA.set(createState([createProcessor('left')]));
        flushAutomergeStorageWrites();
        viewA.hydrate();

        const peerB = createPeer(clone(baseline));
        const viewB = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-0' });
        configureAutomergeStoragePort(peerB.port);
        viewB.hydrate();
        viewB.set(createState([createProcessor('right')]));
        flushAutomergeStorageWrites();
        viewB.hydrate();

        // Exercise both Peer A and Peer B as the local hydrating peer so whichever actor won LWW is tested.
        peerA.replaceDoc(merge(clone(peerA.getDoc()), clone(peerB.getDoc())));
        configureAutomergeStoragePort(peerA.port);
        expect(viewA.hydrate()).toBe(true);
        expect(processorIds(viewA.get())).toEqual(['left', 'right']);

        peerB.replaceDoc(merge(clone(peerB.getDoc()), clone(peerA.getDoc())));
        configureAutomergeStoragePort(peerB.port);
        expect(viewB.hydrate()).toBe(true);
        expect(processorIds(viewB.get())).toEqual(['left', 'right']);
    });

    it('preserves and resolves nested rack conflicts when writing another device or writing without an intervening hydrate', () => {
        const baseline = createV2Baseline('device-0', [createProcessor('base')]);

        const peerA = createPeer(clone(baseline));
        const viewA = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-0' });
        configureAutomergeStoragePort(peerA.port);
        viewA.hydrate();
        viewA.set(createState([createProcessor('left')]));
        flushAutomergeStorageWrites();

        const peerB = createPeer(clone(baseline));
        const viewB = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-0' });
        configureAutomergeStoragePort(peerB.port);
        viewB.hydrate();
        viewB.set(createState([createProcessor('right')]));
        flushAutomergeStorageWrites();

        // Case 1: write to a DIFFERENT device (device-2) without hydrating the merged doc first.
        for (const mergedDoc of bothMergeDirections(peerA.getDoc(), peerB.getDoc())) {
            const mergedPeer = createPeer(mergedDoc);
            const mergedView = createDeviceView({ activeDeviceId: 'device-2', firstDeviceId: 'device-0' });
            configureAutomergeStoragePort(mergedPeer.port);
            mergedView.set(createState([createProcessor('other')]));
            flushAutomergeStorageWrites();

            expect(getConflicts(getSlotRacks(mergedPeer.getDoc()), 'device-1')).toBeUndefined();
            expect(processorIds(mergedView.readRack('device-1'))).toEqual(['left', 'right']);
            expect(processorIds(mergedView.readRack('device-2'))).toEqual(['other']);

            const readerPeer = createPeer(clone(mergedPeer.getDoc()));
            const readerView = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-0' });
            configureAutomergeStoragePort(readerPeer.port);
            expect(readerView.hydrate()).toBe(true);
            expect(processorIds(readerView.get())).toEqual(['left', 'right']);
            expect(processorIds(readerView.readRack('device-2'))).toEqual(['other']);
        }

        // Case 2: write directly to device-1 without calling hydrate() first.
        for (const mergedDoc of bothMergeDirections(peerA.getDoc(), peerB.getDoc())) {
            const mergedPeer = createPeer(mergedDoc);
            const mergedView = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-0' });
            configureAutomergeStoragePort(mergedPeer.port);
            mergedView.set(createState([createProcessor('direct')]));
            flushAutomergeStorageWrites();

            expect(getConflicts(getSlotRacks(mergedPeer.getDoc()), 'device-1')).toBeUndefined();
            const readerPeer = createPeer(clone(mergedPeer.getDoc()));
            const readerView = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-0' });
            configureAutomergeStoragePort(readerPeer.port);
            expect(readerView.hydrate()).toBe(true);
            expect(processorIds(readerView.get())).toEqual(['direct', 'left', 'right']);
        }
    });

    it('merges concurrent v1 to v2 slot conversions targeting the same first device', () => {
        const legacyDoc = createV1LegacyDoc([createProcessor('legacy')]);

        const peerA = createPeer(clone(legacyDoc));
        const viewA = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-1' });
        configureAutomergeStoragePort(peerA.port);
        expect(viewA.hydrate()).toBe(true);
        viewA.set(createState([createProcessor('legacy'), createProcessor('left')]));
        flushAutomergeStorageWrites();

        const peerB = createPeer(clone(legacyDoc));
        const viewB = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-1' });
        configureAutomergeStoragePort(peerB.port);
        expect(viewB.hydrate()).toBe(true);
        viewB.set(createState([createProcessor('legacy'), createProcessor('right')]));
        flushAutomergeStorageWrites();

        for (const mergedDoc of bothMergeDirections(peerA.getDoc(), peerB.getDoc())) {
            const mergedPeer = createPeer(mergedDoc);
            const mergedView = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-1' });
            configureAutomergeStoragePort(mergedPeer.port);

            expect(mergedView.hydrate()).toBe(true);
            expect(processorIds(mergedView.get())).toEqual(['legacy', 'left', 'right']);
            expect(mergedView.listRackDeviceIds()).not.toContain(LEGACY_SHARED_RACK_DEVICE_ID);

            const existingProcessors = mergedView.get()?.processors ?? [];
            mergedView.set(createState([...existingProcessors, createProcessor('after')]));
            flushAutomergeStorageWrites();

            expect(getConflicts(mergedPeer.getDoc(), 'yeast')).toBeUndefined();
            expect(getSlotRacks(mergedPeer.getDoc())).not.toHaveProperty(LEGACY_SHARED_RACK_DEVICE_ID);

            const readerPeer = createPeer(clone(mergedPeer.getDoc()));
            const readerView = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-1' });
            configureAutomergeStoragePort(readerPeer.port);
            expect(readerView.hydrate()).toBe(true);
            expect(processorIds(readerView.get())).toEqual(['legacy', 'left', 'right', 'after']);
        }
    });

    it('merges asymmetric v1 to v2 adoption and edited legacy rack without orphaning the parked key (6a)', () => {
        const legacyDoc = createV1LegacyDoc([createProcessor('legacy', { name: 'Legacy original' })]);

        const peerA = createPeer(clone(legacyDoc));
        const viewA = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-1' });
        configureAutomergeStoragePort(peerA.port);
        viewA.hydrate();
        viewA.set(createState([createProcessor('legacy', { name: 'Legacy edited' }), createProcessor('p1')]));
        flushAutomergeStorageWrites();

        const peerB = createPeer(clone(legacyDoc));
        const viewB = createDeviceView({ activeDeviceId: 'device-2', firstDeviceId: 'device-1' });
        configureAutomergeStoragePort(peerB.port);
        viewB.hydrate();
        viewB.set(createState([createProcessor('p2')]));
        flushAutomergeStorageWrites();

        for (const mergedDoc of bothMergeDirections(peerA.getDoc(), peerB.getDoc())) {
            const mergedPeer = createPeer(mergedDoc);
            const mergedView = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-1' });
            configureAutomergeStoragePort(mergedPeer.port);

            expect(mergedView.hydrate()).toBe(true);
            expect(mergedView.get()?.processors).toEqual([
                createProcessor('legacy', { name: 'Legacy edited' }),
                createProcessor('p1'),
            ]);
            expect(processorIds(mergedView.readRack('device-2'))).toEqual(['p2']);
            expect(mergedView.listRackDeviceIds()).not.toContain(LEGACY_SHARED_RACK_DEVICE_ID);

            const existingProcessors = mergedView.get()?.processors ?? [];
            mergedView.set(createState([...existingProcessors, createProcessor('p3')]));
            flushAutomergeStorageWrites();

            expect(getConflicts(mergedPeer.getDoc(), 'yeast')).toBeUndefined();
            expect(getSlotRacks(mergedPeer.getDoc())).not.toHaveProperty(LEGACY_SHARED_RACK_DEVICE_ID);
            expect(mergedView.listRackDeviceIds()).not.toContain(LEGACY_SHARED_RACK_DEVICE_ID);
        }
    });

    it('respects a tombstone when peer A adopts and deletes the legacy processor while peer B parks it (6b)', () => {
        const legacyDoc = createV1LegacyDoc([createProcessor('legacy')]);

        const peerA = createPeer(clone(legacyDoc));
        const viewA = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-1' });
        configureAutomergeStoragePort(peerA.port);
        viewA.hydrate();
        viewA.set(createState([]));
        flushAutomergeStorageWrites();

        const peerB = createPeer(clone(legacyDoc));
        const viewB = createDeviceView({ activeDeviceId: 'device-2', firstDeviceId: 'device-1' });
        configureAutomergeStoragePort(peerB.port);
        viewB.hydrate();
        viewB.set(createState([createProcessor('p2')]));
        flushAutomergeStorageWrites();

        for (const mergedDoc of bothMergeDirections(peerA.getDoc(), peerB.getDoc())) {
            const mergedPeer = createPeer(mergedDoc);
            const mergedView = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-1' });
            configureAutomergeStoragePort(mergedPeer.port);

            expect(mergedView.hydrate()).toBe(true);
            expect(processorIds(mergedView.get())).toEqual([]);
            expect(processorIds(mergedView.readRack('device-2'))).toEqual(['p2']);
            expect(mergedView.listRackDeviceIds()).not.toContain(LEGACY_SHARED_RACK_DEVICE_ID);

            mergedView.set(createState([createProcessor('fresh')]));
            flushAutomergeStorageWrites();

            expect(getConflicts(mergedPeer.getDoc(), 'yeast')).toBeUndefined();
            expect(getSlotRacks(mergedPeer.getDoc())).not.toHaveProperty(LEGACY_SHARED_RACK_DEVICE_ID);
            expect(processorIds(mergedView.readRack('device-1'))).toEqual(['fresh']);
            expect(processorIds(mergedView.readRack('device-2'))).toEqual(['p2']);
        }
    });

    it('preserves the parked legacy rack when neither peer writes the first device (6c)', () => {
        const legacyDoc = createV1LegacyDoc([createProcessor('legacy')]);

        const peerA = createPeer(clone(legacyDoc));
        const viewA = createDeviceView({ activeDeviceId: 'device-2', firstDeviceId: 'device-1' });
        configureAutomergeStoragePort(peerA.port);
        viewA.hydrate();
        viewA.set(createState([createProcessor('p2')]));
        flushAutomergeStorageWrites();

        const peerB = createPeer(clone(legacyDoc));
        const viewB = createDeviceView({ activeDeviceId: 'device-3', firstDeviceId: 'device-1' });
        configureAutomergeStoragePort(peerB.port);
        viewB.hydrate();
        viewB.set(createState([createProcessor('p3')]));
        flushAutomergeStorageWrites();

        for (const mergedDoc of bothMergeDirections(peerA.getDoc(), peerB.getDoc())) {
            const mergedPeer = createPeer(mergedDoc);
            const mergedView = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-1' });
            configureAutomergeStoragePort(mergedPeer.port);

            expect(mergedView.hydrate()).toBe(true);
            expect(processorIds(mergedView.get())).toEqual(['legacy']);
            expect(processorIds(mergedView.readRack('device-1'))).toEqual(['legacy']);
            expect(processorIds(mergedView.readRack('device-2'))).toEqual(['p2']);
            expect(processorIds(mergedView.readRack('device-3'))).toEqual(['p3']);
            expect(mergedView.listRackDeviceIds()).toContain(LEGACY_SHARED_RACK_DEVICE_ID);
        }
    });

    it('merges concurrent pre-v1 processor-array to v2 slot conversions without orphaning the parked key', () => {
        const preV1Doc = createPreV1LegacyDoc([createProcessor('legacy')]);

        const peerA = createPeer(clone(preV1Doc));
        const viewA = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-1' });
        configureAutomergeStoragePort(peerA.port);
        viewA.hydrate();
        viewA.set(createState([createProcessor('legacy'), createProcessor('p1')]));
        flushAutomergeStorageWrites();

        const peerB = createPeer(clone(preV1Doc));
        const viewB = createDeviceView({ activeDeviceId: 'device-2', firstDeviceId: 'device-1' });
        configureAutomergeStoragePort(peerB.port);
        viewB.hydrate();
        viewB.set(createState([createProcessor('p2')]));
        flushAutomergeStorageWrites();

        for (const mergedDoc of bothMergeDirections(peerA.getDoc(), peerB.getDoc())) {
            const mergedPeer = createPeer(mergedDoc);
            const mergedView = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-1' });
            configureAutomergeStoragePort(mergedPeer.port);

            expect(mergedView.hydrate()).toBe(true);
            expect(processorIds(mergedView.get())).toEqual(['legacy', 'p1']);
            expect(processorIds(mergedView.readRack('device-2'))).toEqual(['p2']);
            expect(mergedView.listRackDeviceIds()).not.toContain(LEGACY_SHARED_RACK_DEVICE_ID);

            const existingProcessors = mergedView.get()?.processors ?? [];
            mergedView.set(createState([...existingProcessors, createProcessor('after')]));
            flushAutomergeStorageWrites();

            expect(getConflicts(mergedPeer.getDoc(), 'yeast')).toBeUndefined();
            expect(getSlotRacks(mergedPeer.getDoc())).not.toHaveProperty(LEGACY_SHARED_RACK_DEVICE_ID);
        }
    });

    it('merges nested racks[deviceId] conflicts when read inside a preview scope', () => {
        const baseline = createV2Baseline('device-0', [createProcessor('base')]);

        const peerA = createPeer(clone(baseline));
        const viewA = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-0' });
        configureAutomergeStoragePort(peerA.port);
        viewA.hydrate();
        viewA.set(createState([createProcessor('left')]));
        flushAutomergeStorageWrites();

        const peerB = createPeer(clone(baseline));
        const viewB = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-0' });
        configureAutomergeStoragePort(peerB.port);
        viewB.hydrate();
        viewB.set(createState([createProcessor('right')]));
        flushAutomergeStorageWrites();

        for (const mergedDoc of bothMergeDirections(peerA.getDoc(), peerB.getDoc())) {
            const preview = createAutomergeStoragePreview(new Map([['root', mergedDoc]]));
            try {
                preview.scope(() => {
                    const previewView = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-0' });
                    expect(processorIds(previewView.get())).toEqual(['left', 'right']);
                    expect(processorIds(previewView.readRack('device-1'))).toEqual(['left', 'right']);
                });
            } finally {
                preview.release();
            }
        }
    });

    it('merges nested racks[deviceId] conflicts inside a top-level conflict on frozen reads, previews, and writes', () => {
        const legacyDoc = createV1LegacyDoc([createProcessor('legacy')]);

        // Branch A: convert v1 -> v2 on device-0, then two sub-peers concurrently create device-2.
        const peerA = createPeer(clone(legacyDoc));
        const viewA = createDeviceView({ activeDeviceId: 'device-0', firstDeviceId: 'device-1' });
        configureAutomergeStoragePort(peerA.port);
        viewA.hydrate();
        viewA.set(createState([createProcessor('d0')]));
        flushAutomergeStorageWrites();

        const peerA1 = createPeer(clone(peerA.getDoc()));
        const viewA1 = createDeviceView({ activeDeviceId: 'device-2', firstDeviceId: 'device-1' });
        configureAutomergeStoragePort(peerA1.port);
        viewA1.hydrate();
        viewA1.set(createState([createProcessor('left')]));
        flushAutomergeStorageWrites();

        const peerA2 = createPeer(clone(peerA.getDoc()));
        const viewA2 = createDeviceView({ activeDeviceId: 'device-2', firstDeviceId: 'device-1' });
        configureAutomergeStoragePort(peerA2.port);
        viewA2.hydrate();
        viewA2.set(createState([createProcessor('right')]));
        flushAutomergeStorageWrites();

        const branchA = merge(peerA1.getDoc(), peerA2.getDoc());

        // Branch B: concurrently convert v1 -> v2 by adopting legacy into device-1.
        const peerB = createPeer(clone(legacyDoc));
        const viewB = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-1' });
        configureAutomergeStoragePort(peerB.port);
        viewB.hydrate();
        viewB.set(createState([createProcessor('legacy'), createProcessor('p1')]));
        flushAutomergeStorageWrites();

        for (const mergedDoc of bothMergeDirections(branchA, peerB.getDoc())) {
            const preview = createAutomergeStoragePreview(new Map([['root', mergedDoc]]));
            try {
                preview.scope(() => {
                    const previewView = createDeviceView({ activeDeviceId: 'device-2', firstDeviceId: 'device-1' });
                    expect(processorIds(previewView.get())).toEqual(['left', 'right']);
                    expect(processorIds(previewView.readRack('device-2'))).toEqual(['left', 'right']);
                });
            } finally {
                preview.release();
            }

            const mergedPeer = createPeer(mergedDoc);
            const mergedView = createDeviceView({ activeDeviceId: 'device-2', firstDeviceId: 'device-1' });
            configureAutomergeStoragePort(mergedPeer.port);

            expect(mergedView.hydrate()).toBe(true);
            expect(processorIds(mergedView.get())).toEqual(['left', 'right']);
            expect(processorIds(mergedView.readRack('device-2'))).toEqual(['left', 'right']);
            expect(processorIds(mergedView.readRack('device-1'))).toEqual(['legacy', 'p1']);
            expect(processorIds(mergedView.readRack('device-0'))).toEqual(['d0']);
            expect(mergedView.listRackDeviceIds()).not.toContain(LEGACY_SHARED_RACK_DEVICE_ID);

            const existing = mergedView.get()?.processors ?? [];
            mergedView.set(createState([...existing, createProcessor('after')]));
            flushAutomergeStorageWrites();

            expect(getConflicts(mergedPeer.getDoc(), 'yeast')).toBeUndefined();
            expect(getConflicts(getSlotRacks(mergedPeer.getDoc()), 'device-2')).toBeUndefined();
            expect(getSlotRacks(mergedPeer.getDoc())).not.toHaveProperty(LEGACY_SHARED_RACK_DEVICE_ID);

            const readerPeer = createPeer(clone(mergedPeer.getDoc()));
            const readerView = createDeviceView({ activeDeviceId: 'device-2', firstDeviceId: 'device-1' });
            configureAutomergeStoragePort(readerPeer.port);
            expect(readerView.hydrate()).toBe(true);
            expect(processorIds(readerView.get())).toEqual(['left', 'right', 'after']);
            expect(processorIds(readerView.readRack('device-1'))).toEqual(['legacy', 'p1']);
            expect(processorIds(readerView.readRack('device-0'))).toEqual(['d0']);
        }
    });

    it('preserves parked legacy processors when deleting the parked key alongside a nested conflict on another device', () => {
        const baseline = createV2Baseline('device-1', [createProcessor('leg')]);
        const withParkedLegacy = change(clone(baseline), (draft) => {
            const racks = getSlotRacks(draft);
            racks[LEGACY_SHARED_RACK_DEVICE_ID] = {
                schemaVersion: 1,
                processors: {
                    leg: { deleted: false, order: 0, value: createProcessor('leg') },
                    extra: { deleted: false, order: 1, value: createProcessor('extra') },
                },
            };
        });

        const peerA = createPeer(clone(withParkedLegacy));
        const viewA = createDeviceView({ activeDeviceId: 'device-3', firstDeviceId: 'device-1' });
        configureAutomergeStoragePort(peerA.port);
        viewA.hydrate();
        viewA.set(createState([createProcessor('d3-left')]));
        flushAutomergeStorageWrites();

        const peerB = createPeer(clone(withParkedLegacy));
        const viewB = createDeviceView({ activeDeviceId: 'device-3', firstDeviceId: 'device-1' });
        configureAutomergeStoragePort(peerB.port);
        viewB.hydrate();
        viewB.set(createState([createProcessor('d3-right')]));
        flushAutomergeStorageWrites();

        for (const mergedDoc of bothMergeDirections(peerA.getDoc(), peerB.getDoc())) {
            const mergedPeer = createPeer(mergedDoc);
            const mergedView = createDeviceView({ activeDeviceId: 'device-2', firstDeviceId: 'device-1' });
            configureAutomergeStoragePort(mergedPeer.port);
            mergedView.set(createState([createProcessor('d2')]));
            flushAutomergeStorageWrites();

            expect(getConflicts(getSlotRacks(mergedPeer.getDoc()), 'device-3')).toBeUndefined();
            expect(getSlotRacks(mergedPeer.getDoc())).not.toHaveProperty(LEGACY_SHARED_RACK_DEVICE_ID);

            const readerPeer = createPeer(clone(mergedPeer.getDoc()));
            const readerView = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-1' });
            configureAutomergeStoragePort(readerPeer.port);
            expect(readerView.hydrate()).toBe(true);
            expect(processorIds(readerView.get())).toEqual(['leg', 'extra']);
            expect(processorIds(readerView.readRack('device-2'))).toEqual(['d2']);
            expect(processorIds(readerView.readRack('device-3'))).toEqual(['d3-left', 'd3-right']);
            expect(readerView.listRackDeviceIds()).not.toContain(LEGACY_SHARED_RACK_DEVICE_ID);
        }
    });

    it('ignores a stale reconciledSlotState when committing over a clean conflict-free v2 doc without hydrating', () => {
        const baseline = createV2Baseline('device-0', [createProcessor('base')]);

        const peerLeft = createPeer(clone(baseline));
        const viewLeft = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-0' });
        configureAutomergeStoragePort(peerLeft.port);
        viewLeft.hydrate();
        viewLeft.set(createState([createProcessor('left')]));
        flushAutomergeStorageWrites();

        const peerRight = createPeer(clone(baseline));
        const viewRight = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-0' });
        configureAutomergeStoragePort(peerRight.port);
        viewRight.hydrate();
        viewRight.set(createState([createProcessor('right')]));
        flushAutomergeStorageWrites();

        const conflictedDoc = merge(clone(peerLeft.getDoc()), clone(peerRight.getDoc()));

        // Peer A hydrates the nested conflict, caching reconciledSlotState.
        const peerA = createPeer(clone(conflictedDoc));
        const viewA = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-0' });
        configureAutomergeStoragePort(peerA.port);
        expect(viewA.hydrate()).toBe(true);
        expect(processorIds(viewA.get())).toEqual(['left', 'right']);

        // Peer B resolves the conflict and adds `remote`, yielding a clean conflict-free v2 slot.
        const peerB = createPeer(clone(conflictedDoc));
        const viewB = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-0' });
        configureAutomergeStoragePort(peerB.port);
        expect(viewB.hydrate()).toBe(true);
        const resolved = viewB.get()?.processors ?? [];
        viewB.set(createState([...resolved, createProcessor('remote')]));
        flushAutomergeStorageWrites();
        expect(getConflicts(getSlotRacks(peerB.getDoc()), 'device-1')).toBeUndefined();

        // Peer A receives Peer B's clean v2 doc and commits a local edit without an intervening hydrate().
        peerA.replaceDoc(clone(peerB.getDoc()));
        configureAutomergeStoragePort(peerA.port);
        const localBase = viewA.get()?.processors ?? [];
        viewA.set(createState([...localBase, createProcessor('local')]));
        flushAutomergeStorageWrites();

        const readerPeer = createPeer(clone(peerA.getDoc()));
        const readerView = createDeviceView({ activeDeviceId: 'device-1', firstDeviceId: 'device-0' });
        configureAutomergeStoragePort(readerPeer.port);
        expect(readerView.hydrate()).toBe(true);
        expect(processorIds(readerView.get())).toEqual(['left', 'right', 'local', 'remote']);
    });
});
