import { change, from, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    AutomergeStorageWriteConflictError,
    configureAutomergeStoragePort,
    createAutomergeStorage,
    flushAutomergeStorageWrites,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';

import {
    readYeastRack,
    setActiveYeastDevice,
    writeYeastRackForDevice,
    yeastStore,
    type YeastProcessorInfo,
} from '../yeastStore';

/**
 * A device rack write carries its own processors, authored against the rack as the document held it. Where
 * the storage re-bases a pending write onto newer authority, that rack must be replayed over the newer one
 * too: the intent, not the visible value, is what the commit writes for a device that is not the active one.
 */
const ACTIVE_DEVICE = 'device-active';
const TARGET_DEVICE = 'device-target';
const REFUSED_DEVICE = 'device-refused';

type PersistedRack = { deleted: boolean; order?: number; value: YeastProcessorInfo };
type TestDocument = { yeast?: unknown };
type RackSlot = { racks: Record<string, { processors: Record<string, PersistedRack> }> };

let document: Doc<TestDocument>;

function processor(id: string): YeastProcessorInfo {
    return { id, type: 'groove', name: id, bypassed: false };
}

function seedDevices(): void {
    const tracks = [ACTIVE_DEVICE, TARGET_DEVICE, REFUSED_DEVICE].map((deviceId) => {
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
    trackStore.set({ ...defaultTrackState, tracks, selectedTrackId: `track-${ACTIVE_DEVICE}` });
}

/** The ids a rack keeps alive in the document, in no particular order. */
function liveProcessorIds(deviceId: string): string[] {
    const slot = document.yeast as RackSlot | undefined;
    const processors = slot?.racks[deviceId]?.processors ?? {};
    const alive = Object.entries(processors).filter(([, entity]) => !entity.deleted);
    return alive.map(([id]) => id).sort();
}

/** A peer adds a processor to a rack in the live document. */
function peerAddsProcessor(deviceId: string, id: string): void {
    document = change(document, (draft) => {
        const slot = (draft as { yeast?: RackSlot }).yeast;
        const rack = slot?.racks[deviceId];
        if (!rack) {
            throw new Error(`Expected a rack for ${deviceId}`);
        }
        rack.processors[id] = { deleted: false, order: 99, value: processor(id) };
    });
}

/** A second slot whose write the document refuses, which rolls the whole owner's change back. */
function createRefusingStorage() {
    return createAutomergeStorage<{ marker: string }>('root', 'refusing', {
        mutateCrdtWithMetadata: () => {
            throw new AutomergeStorageWriteConflictError('refused by a peer');
        },
    });
}

describe('Yeast device rack writes rebased with their pending metadata', () => {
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
        seedDevices();
        setActiveYeastDevice(TARGET_DEVICE);
        yeastStore.set({ processors: [processor('base')], uiLevel: 1 });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(ACTIVE_DEVICE);
        flushAutomergeStorageWrites();
        expect(liveProcessorIds(TARGET_DEVICE)).toEqual(['base']);
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        setActiveYeastDevice(null);
        trackStore.set(defaultTrackState);
    });

    function targetRackPlus(...ids: string[]): YeastProcessorInfo[] {
        return [...readYeastRack(TARGET_DEVICE).processors, ...ids.map(processor)];
    }

    describe('after a refused owner, for the writes that came later', () => {
        function openRefusedOwner() {
            const refusing = createRefusingStorage();
            return runWithAutomergeStorageTransaction(undefined, () => {
                writeYeastRackForDevice(REFUSED_DEVICE, [processor('refused')]);
                refusing.set({ marker: 'refused' });
            });
        }

        it('replays a successor device write over a rack a peer changed before the refusal', () => {
            const refused = openRefusedOwner();
            const successor = runWithAutomergeStorageTransaction(undefined, () => {
                writeYeastRackForDevice(TARGET_DEVICE, targetRackPlus('successor'));
            });

            peerAddsProcessor(TARGET_DEVICE, 'peer');
            expect(() => refused.commit()).toThrow(AutomergeStorageWriteConflictError);
            refused.abort();
            successor.commit();
            flushAutomergeStorageWrites();

            expect(liveProcessorIds(TARGET_DEVICE)).toEqual(['base', 'peer', 'successor']);
            expect(liveProcessorIds(REFUSED_DEVICE)).toEqual([]);
        });
    });

    describe('for owners that write the same device rack concurrently', () => {
        it('keeps both processors when two open scoped owners commit in order', () => {
            const first = runWithAutomergeStorageTransaction(undefined, () => {
                writeYeastRackForDevice(TARGET_DEVICE, targetRackPlus('first'));
            });
            const second = runWithAutomergeStorageTransaction(undefined, () => {
                writeYeastRackForDevice(TARGET_DEVICE, targetRackPlus('second'));
            });

            first.commit();
            second.commit();
            flushAutomergeStorageWrites();

            expect(liveProcessorIds(TARGET_DEVICE)).toEqual(['base', 'first', 'second']);
        });

        it('keeps both processors of two successors written after a refused commit', () => {
            const refusing = createRefusingStorage();
            const refused = runWithAutomergeStorageTransaction(undefined, () => {
                writeYeastRackForDevice(REFUSED_DEVICE, [processor('refused')]);
                refusing.set({ marker: 'refused' });
            });
            const firstSuccessor = runWithAutomergeStorageTransaction(undefined, () => {
                writeYeastRackForDevice(TARGET_DEVICE, targetRackPlus('first'));
            });
            const secondSuccessor = runWithAutomergeStorageTransaction(undefined, () => {
                writeYeastRackForDevice(TARGET_DEVICE, targetRackPlus('second'));
            });

            expect(() => refused.commit()).toThrow(AutomergeStorageWriteConflictError);
            refused.abort();
            firstSuccessor.commit();
            secondSuccessor.commit();
            flushAutomergeStorageWrites();

            expect(liveProcessorIds(TARGET_DEVICE)).toEqual(['base', 'first', 'second']);
        });
    });

    describe('after an unscoped predecessor is settled for a scoped write', () => {
        it('replays the scoped device write over the rack the predecessor committed', () => {
            // The unscoped write stays pending: it is the predecessor the scoped write settles.
            writeYeastRackForDevice(TARGET_DEVICE, targetRackPlus('predecessor'));
            expect(liveProcessorIds(TARGET_DEVICE)).toEqual(['base']);

            const scoped = runWithAutomergeStorageTransaction(undefined, () => {
                writeYeastRackForDevice(TARGET_DEVICE, targetRackPlus('scoped'));
            });
            expect(liveProcessorIds(TARGET_DEVICE)).toEqual(['base', 'predecessor']);
            scoped.commit();
            flushAutomergeStorageWrites();

            expect(liveProcessorIds(TARGET_DEVICE)).toEqual(['base', 'predecessor', 'scoped']);
        });
    });
});
