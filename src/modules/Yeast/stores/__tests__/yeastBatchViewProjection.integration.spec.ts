import { change, clone, from, merge, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { batchStoreUpdates, createStore } from '#/infra/store/createStore';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';

import {
    getActiveYeastDeviceId,
    setActiveYeastDevice,
    yeastStore,
    type YeastProcessorInfo,
    type YeastState,
} from '../yeastStore';

const DEVICE_A = 'device-a';
const DEVICE_B = 'device-b';
const DEVICE_C = 'device-c';

type TrackSlot = {
    tracks: {
        id: string;
        devices: { id: string; type: string }[];
    }[];
    selectedTrackId: string | null;
};

type TestDocument = {
    tracks?: TrackSlot;
    yeast?: unknown;
};

function yeastDevice(deviceId: string): {
    id: string;
    name: string;
    type: 'yeast';
    bypassed: boolean;
    parameterValues: Record<string, never>;
} {
    return { id: deviceId, name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} };
}

function processor(id: string): YeastProcessorInfo {
    return { id, type: 'groove', name: id, bypassed: false };
}

function processorIds(state: YeastState | null): string[] {
    return state?.processors.map((entry) => entry.id) ?? [];
}

function rackEntry(processorId: string): {
    deleted: boolean;
    order: number;
    value: YeastProcessorInfo & { params: Record<string, number> };
} {
    return {
        deleted: false,
        order: 0,
        value: { ...processor(processorId), params: {} },
    };
}

function yeastSlot(racks: Record<string, string[]>): unknown {
    return {
        schemaVersion: 2,
        racks: Object.fromEntries(
            Object.entries(racks).map(([deviceId, ids]) => [
                deviceId,
                {
                    schemaVersion: 1,
                    processors: Object.fromEntries(ids.map((id) => [id, rackEntry(id)])),
                },
            ])
        ),
    };
}

function seedTwoYeastTracks(): void {
    const trackA = createTrack({ id: 'track-a', name: 'Track A', kind: 'midi' });
    trackA.devices.push(yeastDevice(DEVICE_A));
    const trackB = createTrack({ id: 'track-b', name: 'Track B', kind: 'midi' });
    trackB.devices.push(yeastDevice(DEVICE_B));
    trackStore.set({
        ...defaultTrackState,
        tracks: [trackA, trackB],
        selectedTrackId: 'track-a',
    });
}

describe('yeastStore batch view projection', () => {
    let document: Doc<TestDocument>;
    const unsubscribers: (() => void)[] = [];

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
        yeastStore.hydrate();
        setActiveYeastDevice(null);
        seedTwoYeastTracks();
        yeastStore.set({ processors: [processor('proc-a')], uiLevel: 1 });
        setActiveYeastDevice(DEVICE_B);
        yeastStore.set({ processors: [processor('proc-b')], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(null);
    });

    afterEach(() => {
        for (const unsubscribe of unsubscribers) {
            unsubscribe();
        }
        unsubscribers.length = 0;
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        setActiveYeastDevice(null);
        trackStore.set(defaultTrackState);
    });

    it('keeps the old device rack during a batched project replacement and switches to device C after the batch', () => {
        const trackC = createTrack({ id: 'track-c', name: 'Track C', kind: 'midi' });
        trackC.devices.push(yeastDevice(DEVICE_C));

        const replacementDoc = from<TestDocument>({
            tracks: {
                tracks: [trackC],
                selectedTrackId: 'track-c',
            },
            yeast: yeastSlot({
                [DEVICE_A]: ['proc-a-in-new-doc'],
                [DEVICE_C]: ['proc-c'],
            }),
        });

        let duringBatchIds: string[] = [];
        batchStoreUpdates(() => {
            document = replacementDoc;
            trackStore.hydrate();
            yeastStore.hydrate();
            duringBatchIds = processorIds(yeastStore.value);
        });

        expect(duringBatchIds).toEqual(['proc-a-in-new-doc']);
        expect(processorIds(yeastStore.value)).toEqual(['proc-c']);
        expect(getActiveYeastDeviceId()).toBe(DEVICE_C);
    });

    it('keeps the old device rack during a batched peer track deletion and moves to the newly resolved device after', () => {
        const peerDoc = change(clone(document), (draft) => {
            if (!draft.tracks) {
                throw new Error('Expected seeded tracks slot');
            }
            const index = draft.tracks.tracks.findIndex((track) => track.id === 'track-a');
            if (index !== -1) {
                draft.tracks.tracks.splice(index, 1);
            }
            draft.yeast = yeastSlot({
                [DEVICE_A]: ['proc-a-after-merge'],
                [DEVICE_B]: ['proc-b'],
            });
        });

        let duringBatchIds: string[] = [];
        batchStoreUpdates(() => {
            document = merge(document, peerDoc);
            trackStore.hydrate();
            yeastStore.hydrate();
            duringBatchIds = processorIds(yeastStore.value);
        });

        expect(duringBatchIds).toEqual(['proc-a-after-merge']);
        expect(processorIds(yeastStore.value)).toEqual(['proc-b']);
        expect(getActiveYeastDeviceId()).toBe(DEVICE_B);
    });

    it('shows the pinned device rack immediately after setActiveYeastDevice and keeps it after a batched hydrate', () => {
        let afterPinIds: string[] = [];
        let afterHydrateIds: string[] = [];

        batchStoreUpdates(() => {
            setActiveYeastDevice(DEVICE_B);
            afterPinIds = processorIds(yeastStore.value);

            document = change(document, (draft) => {
                draft.yeast = yeastSlot({
                    [DEVICE_A]: ['proc-a-updated'],
                    [DEVICE_B]: ['proc-b-updated'],
                });
            });
            yeastStore.hydrate();
            afterHydrateIds = processorIds(yeastStore.value);
        });

        expect(afterPinIds).toEqual(['proc-b']);
        expect(afterHydrateIds).toEqual(['proc-b-updated']);
        expect(getActiveYeastDeviceId()).toBe(DEVICE_B);
    });

    it('keeps the old device rack when hydrating during a batch notification flush before the track-store notification', () => {
        const earlierStore = createStore<number>({ initialData: 0 });
        let beforeHydrateInFlush: string[] = [];
        let afterHydrateInFlush: string[] = [];

        unsubscribers.push(
            earlierStore.subscribe((value) => {
                if (value !== 1) {
                    return;
                }
                beforeHydrateInFlush = processorIds(yeastStore.value);
                document = change(document, (draft) => {
                    draft.yeast = yeastSlot({
                        [DEVICE_A]: ['proc-a-flush'],
                        [DEVICE_B]: ['proc-b-flush'],
                    });
                });
                yeastStore.hydrate();
                afterHydrateInFlush = processorIds(yeastStore.value);
            })
        );

        const tracks = trackStore.value;
        if (!tracks) {
            throw new Error('Expected seeded tracks');
        }

        batchStoreUpdates(() => {
            earlierStore.set(1);
            trackStore.set({ ...tracks, selectedTrackId: 'track-b' });
        });

        expect(beforeHydrateInFlush).toEqual(['proc-a']);
        expect(afterHydrateInFlush).toEqual(['proc-a-flush']);
        expect(processorIds(yeastStore.value)).toEqual(['proc-b-flush']);
        expect(getActiveYeastDeviceId()).toBe(DEVICE_B);
    });
});
