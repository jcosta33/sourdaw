import { change, from, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';

import {
    readAllYeastRackEntries,
    readYeastRack,
    setActiveYeastDevice,
    writeYeastRackForDevice,
    yeastStore,
    type YeastProcessorInfo,
} from '../yeastStore';

const DEVICE_A = 'device-a';
const DEVICE_B = 'device-b';

type RootDocument = { yeast?: unknown };

let document: Doc<RootDocument>;

function processor(id: string, rate?: number): YeastProcessorInfo {
    const info: YeastProcessorInfo = {
        id,
        type: 'arpeggiator',
        name: id,
        bypassed: false,
    };
    if (rate !== undefined) {
        info.params = { rate_denom: rate };
    }
    return info;
}

function seedDevices(): void {
    const tracks = [DEVICE_A, DEVICE_B].map((deviceId) => {
        const track = createTrack({ id: `track-${deviceId}`, name: deviceId, kind: 'midi' });
        track.devices.push({
            id: deviceId,
            name: 'Yeast',
            type: 'yeast',
            bypassed: false,
            parameterValues: {},
        });
        return track;
    });
    trackStore.set({ ...defaultTrackState, tracks, selectedTrackId: `track-${DEVICE_A}` });
}

function processorIds(rack: readonly YeastProcessorInfo[]): string[] {
    return rack.map((entry) => entry.id).sort();
}

function viewedIds(): string[] {
    return processorIds(yeastStore.value?.processors ?? []);
}

function rackIds(deviceId: string): string[] {
    return processorIds(readYeastRack(deviceId).processors);
}

function viewedRate(processorId: string): unknown {
    return yeastStore.value?.processors.find((entry) => entry.id === processorId)?.params?.rate_denom;
}

function rackRate(deviceId: string, processorId: string): unknown {
    return readYeastRack(deviceId).processors.find((entry) => entry.id === processorId)?.params?.rate_denom;
}

function peerAddsProcessor(deviceId: string, id: string): void {
    document = change(document, (draft) => {
        const yeast = draft.yeast as { racks?: Record<string, { processors?: Record<string, unknown> }> } | undefined;
        const processors = yeast?.racks?.[deviceId]?.processors;
        if (!processors) {
            throw new Error(`Expected a persisted rack for ${deviceId}`);
        }
        processors[id] = {
            deleted: false,
            order: 99,
            value: processor(id, 8),
        };
    });
}

function peerSetsRate(deviceId: string, processorId: string, rate: number): void {
    document = change(document, (draft) => {
        const yeast = draft.yeast as
            | {
                  racks?: Record<
                      string,
                      { processors?: Record<string, { value?: { params?: Record<string, number> } }> }
                  >;
              }
            | undefined;
        const entity = yeast?.racks?.[deviceId]?.processors?.[processorId];
        if (!entity?.value) {
            throw new Error(`Expected a persisted processor ${processorId} in ${deviceId}`);
        }
        if (!entity.value.params) {
            entity.value.params = {};
        }
        entity.value.params.rate_denom = rate;
    });
}

function setViewedRack(deviceId: string, processors: YeastProcessorInfo[]): void {
    const current = yeastStore.value ?? { processors: [], uiLevel: 1 };
    yeastStore.set({ ...current, processors });
    const state = readYeastRack(deviceId);
    expect(processorIds(state.processors)).toEqual(processorIds(processors));
}

describe('Yeast pending-view semantics', () => {
    beforeEach(() => {
        document = from({});
        configureAutomergeStoragePort({
            getDoc: () => document,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                document = change(document, (draft) => changeFn(draft));
            },
        });
        yeastStore.hydrate();
        setActiveYeastDevice(null);
        seedDevices();
        setActiveYeastDevice(DEVICE_A);
        yeastStore.set({ processors: [processor('base-a', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(DEVICE_B);
        yeastStore.set({ processors: [processor('base-b', 8)], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(DEVICE_A);
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        setActiveYeastDevice(null);
        trackStore.set(defaultTrackState);
    });

    it('keeps a hydrated peer processor when switching back to a device with a pending edit', () => {
        const pending = runWithAutomergeStorageTransaction(undefined, () => {
            setViewedRack(DEVICE_A, [processor('base-a', 8), processor('chord-a', 8)]);
        });

        setActiveYeastDevice(DEVICE_B);
        peerAddsProcessor(DEVICE_A, 'peer-a');
        yeastStore.hydrate();
        setActiveYeastDevice(DEVICE_A);

        const observed = { view: viewedIds(), rack: rackIds(DEVICE_A) };
        pending.abort();

        expect(observed).toEqual({
            view: ['base-a', 'chord-a', 'peer-a'],
            rack: ['base-a', 'chord-a', 'peer-a'],
        });
    });

    it('keeps a hydrated peer processor after aborting an unrelated pending edit', () => {
        const first = runWithAutomergeStorageTransaction(undefined, () => {
            setViewedRack(DEVICE_A, [processor('base-a', 8), processor('chord-a', 8)]);
        });
        setActiveYeastDevice(DEVICE_B);
        peerAddsProcessor(DEVICE_A, 'peer-a');
        yeastStore.hydrate();
        setActiveYeastDevice(DEVICE_A);

        const second = runWithAutomergeStorageTransaction(undefined, () => {
            setViewedRack(DEVICE_A, [...readYeastRack(DEVICE_A).processors, processor('added', 8)]);
        });
        second.abort();

        const observed = { view: viewedIds(), rack: rackIds(DEVICE_A) };
        first.abort();

        expect(observed).toEqual({
            view: ['base-a', 'chord-a', 'peer-a'],
            rack: ['base-a', 'chord-a', 'peer-a'],
        });
    });

    it('isolates owner-scoped reads of the viewed rack from another owner pending edit', () => {
        const writer = runWithAutomergeStorageTransaction(undefined, () => {
            setViewedRack(DEVICE_A, [processor('base-a', 8), processor('other', 8)]);
        });

        let scopedView: string[] = [];
        let scopedEntries: string[] = [];
        const reader = runWithAutomergeStorageTransaction(undefined, () => {
            scopedView = rackIds(DEVICE_A);
            scopedEntries = readAllYeastRackEntries()
                .filter((entry) => entry.deviceId === DEVICE_A)
                .flatMap((entry) => processorIds(entry.state.processors));
        });
        const outsideView = rackIds(DEVICE_A);

        reader.abort();
        writer.abort();

        expect({ scopedView, scopedEntries, outsideView }).toEqual({
            scopedView: ['base-a'],
            scopedEntries: ['base-a'],
            outsideView: ['base-a', 'other'],
        });
    });

    it('replays every set of one pending journal in a switched view and per-device read', () => {
        const pending = runWithAutomergeStorageTransaction(undefined, () => {
            setViewedRack(DEVICE_A, [processor('base-a', 8), processor('added-a', 8)]);
            setViewedRack(DEVICE_A, [processor('base-a', 8), processor('added-a', 8), processor('added-a2', 8)]);
        });

        setActiveYeastDevice(DEVICE_B);
        setActiveYeastDevice(DEVICE_A);

        const observed = { view: viewedIds(), rack: rackIds(DEVICE_A) };
        pending.abort();

        expect(observed).toEqual({
            view: ['added-a', 'added-a2', 'base-a'],
            rack: ['added-a', 'added-a2', 'base-a'],
        });
    });

    it('shows every pending addition to a non-viewed device', () => {
        const base = () => [processor('base-b', 8)];
        const first = runWithAutomergeStorageTransaction(undefined, () => {
            writeYeastRackForDevice(DEVICE_B, [...base(), processor('first-b', 8)]);
        });
        const second = runWithAutomergeStorageTransaction(undefined, () => {
            writeYeastRackForDevice(DEVICE_B, [...base(), processor('second-b', 8)]);
        });

        const read = rackIds(DEVICE_B);
        first.abort();
        second.abort();

        expect(read).toEqual(['base-b', 'first-b', 'second-b']);
    });

    it('replays an active and a device-targeted pending journal for one device', () => {
        setActiveYeastDevice(DEVICE_B);
        const pending = runWithAutomergeStorageTransaction(undefined, () => {
            writeYeastRackForDevice(DEVICE_B, [processor('base-b', 8), processor('device-added', 8)]);
            const view = yeastStore.value ?? { processors: [], uiLevel: 1 };
            yeastStore.set({ ...view, processors: [...view.processors, processor('active-added', 8)] });
        });

        setActiveYeastDevice(DEVICE_A);
        setActiveYeastDevice(DEVICE_B);

        const observed = { view: viewedIds(), rack: rackIds(DEVICE_B) };
        pending.abort();

        expect(observed).toEqual({
            view: ['active-added', 'base-b', 'device-added'],
            rack: ['active-added', 'base-b', 'device-added'],
        });
    });

    it('keeps a device-targeted pending addition and a hydrated peer param edit after switching to it', () => {
        setActiveYeastDevice(DEVICE_A);
        const pending = runWithAutomergeStorageTransaction(undefined, () => {
            writeYeastRackForDevice(DEVICE_B, [processor('base-b', 8), processor('added-b', 8)]);
        });

        setActiveYeastDevice(DEVICE_B);
        peerSetsRate(DEVICE_B, 'base-b', 99);
        yeastStore.hydrate();

        const observed = {
            view: viewedIds(),
            rack: rackIds(DEVICE_B),
            viewRate: viewedRate('base-b'),
            rackRate: rackRate(DEVICE_B, 'base-b'),
        };
        pending.abort();

        expect(observed).toEqual({
            view: ['added-b', 'base-b'],
            rack: ['added-b', 'base-b'],
            viewRate: 99,
            rackRate: 99,
        });
    });

    it('drops an aborted edit from the view while a newer pending edit survives and commits', () => {
        const first = runWithAutomergeStorageTransaction(undefined, () => {
            setViewedRack(DEVICE_A, [processor('base-a', 8), processor('ghost-a', 8)]);
        });
        const second = runWithAutomergeStorageTransaction(undefined, () => {
            setViewedRack(DEVICE_A, [processor('base-a', 8), processor('ghost-a', 8), processor('added-a2', 8)]);
        });

        first.abort();
        const afterAbort = { view: viewedIds(), rack: rackIds(DEVICE_A) };
        second.commit();
        flushAutomergeStorageWrites();
        const afterCommit = { view: viewedIds(), rack: rackIds(DEVICE_A) };

        expect({ afterAbort, afterCommit }).toEqual({
            afterAbort: { view: ['added-a2', 'base-a'], rack: ['added-a2', 'base-a'] },
            afterCommit: { view: ['added-a2', 'base-a'], rack: ['added-a2', 'base-a'] },
        });
    });

    it('keeps the selected device visible when another device pending edit commits', () => {
        const first = runWithAutomergeStorageTransaction(undefined, () => {
            setViewedRack(DEVICE_A, [processor('base-a', 8), processor('edit1', 8)]);
        });
        const second = runWithAutomergeStorageTransaction(undefined, () => {
            setViewedRack(DEVICE_A, [processor('base-a', 8), processor('edit1', 8), processor('edit2', 8)]);
        });

        setActiveYeastDevice(DEVICE_B);
        first.commit();
        flushAutomergeStorageWrites();
        const afterCommit = { view: viewedIds(), rackB: rackIds(DEVICE_B), rackA: rackIds(DEVICE_A) };
        second.abort();

        expect(afterCommit).toEqual({
            view: ['base-b'],
            rackB: ['base-b'],
            // Outside a transaction every owner's pending write is visible; the second is still open.
            rackA: ['base-a', 'edit1', 'edit2'],
        });
    });

    it('excludes another owner pending edit from a switch projection inside a transaction', () => {
        const writer = runWithAutomergeStorageTransaction(undefined, () => {
            writeYeastRackForDevice(DEVICE_B, [processor('base-b', 8), processor('first', 8)]);
        });

        let viewOnSwitch: string[] = [];
        let rackOnSwitch: string[] = [];
        const reader = runWithAutomergeStorageTransaction(undefined, () => {
            setActiveYeastDevice(DEVICE_B);
            viewOnSwitch = viewedIds();
            rackOnSwitch = rackIds(DEVICE_B);
            const view = yeastStore.value ?? { processors: [], uiLevel: 1 };
            yeastStore.set({ ...view, processors: [...view.processors, processor('second', 8)] });
        });

        writer.abort();
        reader.commit();
        flushAutomergeStorageWrites();
        const persisted = processorIds(readYeastRack(DEVICE_B).processors);

        expect({ viewOnSwitch, rackOnSwitch, persisted }).toEqual({
            viewOnSwitch: ['base-b'],
            rackOnSwitch: ['base-b'],
            persisted: ['base-b', 'second'],
        });
    });
});
