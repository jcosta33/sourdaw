import { change, from, getHeads, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';

import {
    getPinnedYeastDevice,
    readAllYeastRackEntries,
    setActiveYeastDevice,
    yeastStore,
} from '../../stores/yeastStore';
import { hydrateYeastState } from '../hydrateYeastState';
import { publishYeastRuntimeStatus } from '../publishYeastRuntimeStatus';
import { setYeastUiLevel } from '../setYeastUiLevel';

const runtimeState: {
    status: 'uninitialized' | 'ready' | 'unavailable';
    error: string | undefined;
} = {
    status: 'ready',
    error: undefined,
};

vi.mock('../../engine/yeastRuntime', () => ({
    getYeastRuntimeStatus: () => runtimeState.status,
    getYeastRuntimeError: () => runtimeState.error,
}));

type RootDocument = { yeast?: unknown };

const TRACK_A = 'track-a';
const TRACK_B = 'track-b';
const DEV_A = 'dev-a';
const DEV_B = 'dev-b';

function midiTrack(id: string, deviceId: string): ReturnType<typeof createTrack> {
    return {
        ...createTrack({ id, initialAlternativeId: `alt-${id}`, name: id, kind: 'midi', withoutDefaultDevice: true }),
        devices: [{ id: deviceId, name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }],
    };
}

function slotRackKeys(document: Doc<RootDocument>): string[] {
    const slot = document.yeast as { racks?: Record<string, unknown> } | undefined;
    if (!slot?.racks) {
        return [];
    }
    return Object.keys(slot.racks).sort();
}

describe('yeast deleted-device write guards (#8598)', () => {
    let document: Doc<RootDocument>;

    beforeEach(() => {
        runtimeState.status = 'ready';
        runtimeState.error = undefined;
        document = from<RootDocument>({});
        configureAutomergeStoragePort({
            getDoc: () => document,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                document = change(document, (draft) => changeFn(draft as unknown as Record<string, unknown>));
            },
        });
        trackStore.set({
            tracks: [midiTrack(TRACK_A, DEV_A), midiTrack(TRACK_B, DEV_B)],
            selectedTrackId: TRACK_A,
            ghostClips: [],
        });
        yeastStore.hydrate();
        setActiveYeastDevice(null);
        // Clear any local-only runtimeStatus/uiLevel left by a previous test, then flush setup writes.
        yeastStore.set({ processors: [], uiLevel: 1 });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        setActiveYeastDevice(null);
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    it('does not write a deleted pinned device rack when setYeastUiLevel changes', () => {
        setActiveYeastDevice(DEV_A);

        trackStore.set({
            tracks: [midiTrack(TRACK_B, DEV_B)],
            selectedTrackId: TRACK_B,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
        const headsBefore = getHeads(document);

        setYeastUiLevel(3);
        flushAutomergeStorageWrites();

        expect(slotRackKeys(document)).toEqual([]);
        expect(getHeads(document)).toEqual(headsBefore);
        expect(yeastStore.value?.uiLevel).toBe(3);
    });

    it('skips publishing runtime status for a deleted non-active device without touching pin, document, or store', () => {
        setActiveYeastDevice(DEV_B);
        const notifications = vi.fn();
        const unsubscribe = yeastStore.subscribe(notifications);

        trackStore.set({
            tracks: [midiTrack(TRACK_B, DEV_B)],
            selectedTrackId: TRACK_B,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
        const headsBefore = getHeads(document);
        notifications.mockClear();

        publishYeastRuntimeStatus(DEV_A);
        flushAutomergeStorageWrites();
        unsubscribe();

        expect(slotRackKeys(document)).toEqual([]);
        expect(getHeads(document)).toEqual(headsBefore);
        expect(getPinnedYeastDevice()).toBe(DEV_B);
        expect(notifications).not.toHaveBeenCalled();
        expect(yeastStore.value?.runtimeStatus).toBeUndefined();
    });

    it('does not prematurely flush a pending write on the pinned device when publishing status for a deleted device', () => {
        setActiveYeastDevice(DEV_B);
        trackStore.set({
            tracks: [midiTrack(TRACK_B, DEV_B)],
            selectedTrackId: TRACK_B,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
        yeastStore.set({
            processors: [{ id: 'proc-b', type: 'chord', name: 'Chord', bypassed: false }],
            uiLevel: 1,
        });

        publishYeastRuntimeStatus(DEV_A);
        expect(slotRackKeys(document)).toEqual([]);

        flushAutomergeStorageWrites();
        expect(slotRackKeys(document)).toEqual([DEV_B]);
    });

    it('skips publishing runtime status when the deleted device is still pinned', () => {
        setActiveYeastDevice(DEV_A);

        trackStore.set({
            tracks: [midiTrack(TRACK_B, DEV_B)],
            selectedTrackId: TRACK_B,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
        const headsBefore = getHeads(document);

        publishYeastRuntimeStatus(DEV_A);
        flushAutomergeStorageWrites();

        expect(slotRackKeys(document)).toEqual([]);
        expect(getHeads(document)).toEqual(headsBefore);
        expect(yeastStore.value?.runtimeStatus).toBeUndefined();
    });

    it('restores the previous pin when yeastStore.set throws during a temporary pin for a live non-active device', () => {
        setActiveYeastDevice(DEV_B);
        runtimeState.status = 'unavailable';
        const setSpy = vi.spyOn(yeastStore, 'set').mockImplementationOnce(() => {
            throw new Error('boom');
        });

        expect(() => publishYeastRuntimeStatus(DEV_A)).toThrow('boom');
        expect(getPinnedYeastDevice()).toBe(DEV_B);
        expect(setSpy).toHaveBeenCalledTimes(1);
    });

    it('preserves a stored-arrangement rack when hydrateYeastState receives a device not in trackStore', () => {
        hydrateYeastState({
            racks: {
                'stored-only-dev': {
                    processors: [{ id: 'stored-proc', type: 'chord', name: 'Chord', bypassed: false }],
                },
            },
        });
        flushAutomergeStorageWrites();

        expect(slotRackKeys(document)).toContain('stored-only-dev');
        expect(readAllYeastRackEntries().map((entry) => entry.deviceId)).toContain('stored-only-dev');
    });

    it('does not adopt a legacy v1 flat slot when operating on a deleted device', () => {
        document = change(document, (draft) => {
            draft.yeast = {
                schemaVersion: 1,
                processors: {
                    'legacy-proc': {
                        deleted: false,
                        order: 0,
                        value: {
                            id: 'legacy-proc',
                            type: 'chord',
                            name: 'Legacy Chord',
                            bypassed: false,
                        },
                    },
                },
            };
        });
        const originalSlot = structuredClone(document.yeast);
        yeastStore.hydrate();
        setActiveYeastDevice(DEV_A);

        trackStore.set({
            tracks: [midiTrack(TRACK_B, DEV_B)],
            selectedTrackId: TRACK_B,
            ghostClips: [],
        });

        setYeastUiLevel(3);
        publishYeastRuntimeStatus(DEV_A);
        flushAutomergeStorageWrites();

        expect(structuredClone(document.yeast)).toEqual(originalSlot);
    });
});
