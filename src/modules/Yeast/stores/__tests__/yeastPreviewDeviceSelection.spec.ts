import { change, from, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { batchStoreUpdates } from '#/infra/store/createStore';
import {
    configureAutomergeStoragePort,
    createAutomergeStoragePreview,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';

import {
    nonActiveYeastDeviceId,
    readYeastRack,
    setActiveYeastDevice,
    writeYeastRackForDevice,
    yeastStore,
    type YeastProcessorInfo,
} from '../yeastStore';

const TRACK_A = 'track-yeast-a';
const TRACK_B = 'track-yeast-b';
const DEVICE_A = 'device-a';
const DEVICE_B = 'device-b';

type TestDocument = { yeast?: unknown };
type PersistedProcessorEntity = {
    deleted: boolean;
    order?: number;
    value: YeastProcessorInfo;
};
type PersistedYeastSlot = {
    schemaVersion?: number;
    racks?: Record<string, { processors?: Record<string, PersistedProcessorEntity> }>;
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

function seedTwoYeastTracks(selectedTrackId: string = TRACK_A): void {
    const trackA = createTrack({ id: TRACK_A, name: 'Yeast A', kind: 'midi' });
    trackA.devices.push(yeastDevice(DEVICE_A));
    const trackB = createTrack({ id: TRACK_B, name: 'Yeast B', kind: 'midi' });
    trackB.devices.push(yeastDevice(DEVICE_B));
    trackStore.set({ ...defaultTrackState, tracks: [trackA, trackB], selectedTrackId });
}

function selectTrack(trackId: string): void {
    const current = trackStore.value ?? defaultTrackState;
    trackStore.set({ ...current, selectedTrackId: trackId });
}

function processor(id: string, bypassed = false): YeastProcessorInfo {
    return { id, type: 'groove', name: id, bypassed };
}

function liveProcessorIds(rootDocument: Readonly<Record<string, unknown>> | undefined, deviceId: string): string[] {
    const slot = rootDocument?.yeast as PersistedYeastSlot | undefined;
    const entities = slot?.racks?.[deviceId]?.processors;
    if (!entities) {
        return [];
    }
    return Object.entries(entities)
        .filter(([, entity]) => entity.deleted === false)
        .toSorted((left, right) => {
            const leftOrder = left[1].order ?? Number.POSITIVE_INFINITY;
            const rightOrder = right[1].order ?? Number.POSITIVE_INFINITY;
            if (leftOrder !== rightOrder) {
                return leftOrder - rightOrder;
            }
            if (left[0] < right[0]) {
                return -1;
            }
            return left[0] > right[0] ? 1 : 0;
        })
        .map(([id]) => id);
}

describe('yeast preview device selection (#8690)', () => {
    let document: Doc<TestDocument>;

    function seedInitialRacks(processorsA: YeastProcessorInfo[], processorsB: YeastProcessorInfo[]): void {
        selectTrack(TRACK_A);
        yeastStore.set({ processors: processorsA, uiLevel: 1 });
        flushAutomergeStorageWrites();
        selectTrack(TRACK_B);
        yeastStore.set({ processors: processorsB, uiLevel: 1 });
        flushAutomergeStorageWrites();
        selectTrack(TRACK_A);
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
        yeastStore.hydrate();
        setActiveYeastDevice(null);
        seedTwoYeastTracks(TRACK_A);
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        setActiveYeastDevice(null);
        trackStore.set(defaultTrackState);
    });

    it('writes unnamed yeastStore.set to the newly selected device across two preview scopes', () => {
        seedInitialRacks([processor('p-a')], []);
        const target = processor('p-new');
        const preview = createAutomergeStoragePreview(new Map([['root', document]]));
        try {
            preview.scope(() => {
                expect(yeastStore.value?.processors.map((item) => item.id)).toEqual(['p-a']);
            });
            preview.scope(() => {
                selectTrack(TRACK_B);
                yeastStore.set({ processors: [target], uiLevel: 1 });
            });

            const previewDoc = preview.getDocument('root');
            const previewRacks = {
                a: liveProcessorIds(previewDoc, DEVICE_A),
                b: liveProcessorIds(previewDoc, DEVICE_B),
            };
            expect(previewRacks).toEqual({ a: ['p-a'], b: ['p-new'] });

            // Compare against live execution of the same sequence from the same initial state.
            selectTrack(TRACK_A);
            expect(yeastStore.value?.processors.map((item) => item.id)).toEqual(['p-a']);
            selectTrack(TRACK_B);
            yeastStore.set({ processors: [target], uiLevel: 1 });
            flushAutomergeStorageWrites();
            expect({
                a: liveProcessorIds(document, DEVICE_A),
                b: liveProcessorIds(document, DEVICE_B),
            }).toEqual(previewRacks);
        } finally {
            preview.release();
        }
    });

    it('writes unnamed yeastStore.set to the newly selected device within a single preview scope', () => {
        seedInitialRacks([processor('p-a')], []);
        const target = processor('p-single');
        const preview = createAutomergeStoragePreview(new Map([['root', document]]));
        try {
            preview.scope(() => {
                expect(yeastStore.value?.processors.map((item) => item.id)).toEqual(['p-a']);
                selectTrack(TRACK_B);
                yeastStore.set({ processors: [target], uiLevel: 1 });
            });

            const previewDoc = preview.getDocument('root');
            const previewRacks = {
                a: liveProcessorIds(previewDoc, DEVICE_A),
                b: liveProcessorIds(previewDoc, DEVICE_B),
            };
            expect(previewRacks).toEqual({ a: ['p-a'], b: ['p-single'] });

            selectTrack(TRACK_A);
            expect(yeastStore.value?.processors.map((item) => item.id)).toEqual(['p-a']);
            selectTrack(TRACK_B);
            yeastStore.set({ processors: [target], uiLevel: 1 });
            flushAutomergeStorageWrites();
            expect({
                a: liveProcessorIds(document, DEVICE_A),
                b: liveProcessorIds(document, DEVICE_B),
            }).toEqual(previewRacks);
        } finally {
            preview.release();
        }
    });

    it('updates yeastStore.value, readYeastRack, and nonActiveYeastDeviceId after selecting track B in preview', () => {
        seedInitialRacks([processor('p-a')], [processor('p-b')]);
        const preview = createAutomergeStoragePreview(new Map([['root', document]]));
        try {
            preview.scope(() => {
                expect(yeastStore.value?.processors.map((item) => item.id)).toEqual(['p-a']);
                selectTrack(TRACK_B);
                expect(yeastStore.value?.processors.map((item) => item.id)).toEqual(['p-b']);
                expect(readYeastRack(DEVICE_A).processors.map((item) => item.id)).toEqual(['p-a']);
                expect(readYeastRack(DEVICE_B).processors.map((item) => item.id)).toEqual(['p-b']);
                expect(nonActiveYeastDeviceId(DEVICE_B)).toBeNull();
                expect(nonActiveYeastDeviceId(DEVICE_A)).toBe(DEVICE_A);
            });
        } finally {
            preview.release();
        }
    });

    it('records a write of the same processor after switching from A to empty B in preview', () => {
        const shared = processor('p-same');
        seedInitialRacks([shared], []);
        const preview = createAutomergeStoragePreview(new Map([['root', document]]));
        try {
            preview.scope(() => {
                expect(yeastStore.value?.processors.map((item) => item.id)).toEqual(['p-same']);
                selectTrack(TRACK_B);
                yeastStore.set({ processors: [shared], uiLevel: 1 });
            });

            const previewDoc = preview.getDocument('root');
            expect(liveProcessorIds(previewDoc, DEVICE_A)).toEqual(['p-same']);
            expect(liveProcessorIds(previewDoc, DEVICE_B)).toEqual(['p-same']);
        } finally {
            preview.release();
        }
    });

    it('round-trips multiple switches in preview without mutating live store or document', () => {
        seedInitialRacks([processor('p-a1')], [processor('p-b1')]);
        const liveDocBefore = {
            a: liveProcessorIds(document, DEVICE_A),
            b: liveProcessorIds(document, DEVICE_B),
        };
        const liveValueBefore = yeastStore.value?.processors.map((item) => item.id);

        const preview = createAutomergeStoragePreview(new Map([['root', document]]));
        try {
            preview.scope(() => {
                yeastStore.set({ processors: [processor('p-a2')], uiLevel: 1 });
                selectTrack(TRACK_B);
                expect(yeastStore.value?.processors.map((item) => item.id)).toEqual(['p-b1']);
                yeastStore.set({ processors: [processor('p-b2')], uiLevel: 1 });
                selectTrack(TRACK_A);
                expect(yeastStore.value?.processors.map((item) => item.id)).toEqual(['p-a2']);
            });

            const previewDoc = preview.getDocument('root');
            expect(liveProcessorIds(previewDoc, DEVICE_A)).toEqual(['p-a2']);
            expect(liveProcessorIds(previewDoc, DEVICE_B)).toEqual(['p-b2']);
        } finally {
            preview.release();
        }

        // Restore selection to A and verify live truth was untouched.
        selectTrack(TRACK_A);
        expect(yeastStore.value?.processors.map((item) => item.id)).toEqual(liveValueBefore);
        expect({
            a: liveProcessorIds(document, DEVICE_A),
            b: liveProcessorIds(document, DEVICE_B),
        }).toEqual(liveDocBefore);
    });

    it('writes explicit-device edits to A while preview view reflects newly selected B', () => {
        seedInitialRacks([processor('p-a')], [processor('p-b')]);
        const preview = createAutomergeStoragePreview(new Map([['root', document]]));
        try {
            preview.scope(() => {
                expect(yeastStore.value?.processors.map((item) => item.id)).toEqual(['p-a']);
                selectTrack(TRACK_B);
                writeYeastRackForDevice(DEVICE_A, [processor('p-explicit')]);
                expect(yeastStore.value?.processors.map((item) => item.id)).toEqual(['p-b']);
            });

            const previewDoc = preview.getDocument('root');
            expect(liveProcessorIds(previewDoc, DEVICE_A)).toEqual(['p-explicit']);
            expect(liveProcessorIds(previewDoc, DEVICE_B)).toEqual(['p-b']);
        } finally {
            preview.release();
        }
    });

    it('keeps unnamed writes on device A when selection changes are deferred inside batchStoreUpdates', () => {
        seedInitialRacks([processor('p-a')], [processor('p-b')]);
        const preview = createAutomergeStoragePreview(new Map([['root', document]]));
        try {
            batchStoreUpdates(() => {
                selectTrack(TRACK_B);
                preview.scope(() => {
                    expect(yeastStore.value?.processors.map((item) => item.id)).toEqual(['p-a']);
                    yeastStore.set({ processors: [processor('p-deferred')], uiLevel: 1 });
                });
            });

            const previewDoc = preview.getDocument('root');
            expect(liveProcessorIds(previewDoc, DEVICE_A)).toEqual(['p-deferred']);
            expect(liveProcessorIds(previewDoc, DEVICE_B)).toEqual(['p-b']);
        } finally {
            preview.release();
        }

        // Compare against live deferred batch behavior from the same state.
        seedInitialRacks([processor('p-a')], [processor('p-b')]);
        batchStoreUpdates(() => {
            selectTrack(TRACK_B);
            expect(yeastStore.value?.processors.map((item) => item.id)).toEqual(['p-a']);
            yeastStore.set({ processors: [processor('p-deferred')], uiLevel: 1 });
        });
        flushAutomergeStorageWrites();
        expect(liveProcessorIds(document, DEVICE_A)).toEqual(['p-deferred']);
        expect(liveProcessorIds(document, DEVICE_B)).toEqual(['p-b']);
    });
});
