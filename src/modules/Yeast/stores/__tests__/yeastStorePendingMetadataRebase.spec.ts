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
    LEGACY_SHARED_RACK_DEVICE_ID,
    readAllYeastRackEntries,
    readAllYeastRacks,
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
type RackSlot = { racks: Record<string, { processors: Record<string, PersistedRack> }> };
type RootDocument = { yeast?: RackSlot };

let document: Doc<RootDocument>;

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
    const slot = document.yeast;
    const processors = slot?.racks[deviceId]?.processors ?? {};
    const alive = Object.entries(processors).filter(([, entity]) => !entity.deleted);
    return alive.map(([id]) => id).sort();
}

/** A peer adds a processor to a rack in the live document. */
function peerAddsProcessor(deviceId: string, id: string): void {
    document = change(document, (draft) => {
        const slot = draft.yeast;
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
                document = change(document, (draft) => changeFn(draft));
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

    describe('when the viewed device changes inside the open transaction', () => {
        function commitInOneTransaction(write: () => void): void {
            const owner = runWithAutomergeStorageTransaction(undefined, write);
            owner.commit();
            flushAutomergeStorageWrites();
        }

        function viewedProcessors(): YeastProcessorInfo[] {
            const current = yeastStore.value;
            if (!current) {
                throw new Error('Expected a hydrated Yeast store');
            }
            return [...current.processors];
        }

        it('commits a write to the device it was authored for, not to the device viewed at commit', () => {
            commitInOneTransaction(() => {
                yeastStore.set({ processors: [processor('edit')], uiLevel: 1 });
                setActiveYeastDevice(TARGET_DEVICE);
            });

            expect(liveProcessorIds(ACTIVE_DEVICE)).toEqual(['edit']);
            expect(liveProcessorIds(TARGET_DEVICE)).toEqual(['base']);
        });

        it('keeps an earlier device write when the view moves to that device and writes again', () => {
            commitInOneTransaction(() => {
                writeYeastRackForDevice(TARGET_DEVICE, targetRackPlus('added'));
                setActiveYeastDevice(TARGET_DEVICE);
                yeastStore.set({ processors: [...viewedProcessors(), processor('later')], uiLevel: 1 });
            });

            expect(liveProcessorIds(TARGET_DEVICE)).toEqual(['added', 'base', 'later']);
        });

        it('keeps an earlier device write when the view moves to that device and rewrites its own rack', () => {
            commitInOneTransaction(() => {
                writeYeastRackForDevice(TARGET_DEVICE, targetRackPlus('added'));
                setActiveYeastDevice(TARGET_DEVICE);
                yeastStore.set({ processors: viewedProcessors(), uiLevel: 1 });
            });

            expect(liveProcessorIds(TARGET_DEVICE)).toEqual(['added', 'base']);
        });

        function rackKeysInSlot(): string[] {
            return Object.keys(document.yeast?.racks ?? {}).sort();
        }

        it('creates no rack for a newly viewed device whose view value is set unchanged', () => {
            expect(rackKeysInSlot()).toEqual([TARGET_DEVICE]);

            commitInOneTransaction(() => {
                setActiveYeastDevice(TARGET_DEVICE);
                yeastStore.set({ processors: [...viewedProcessors(), processor('edit')], uiLevel: 1 });
                setActiveYeastDevice(REFUSED_DEVICE);
                yeastStore.set({ processors: viewedProcessors(), uiLevel: 1 });
            });

            expect(liveProcessorIds(TARGET_DEVICE)).toEqual(['base', 'edit']);
            expect(rackKeysInSlot()).toEqual([TARGET_DEVICE]);
        });

        it('leaves a parked legacy rack parked when the first device is viewed and set unchanged', () => {
            document = change(document, (draft) => {
                // A v1 slot holds one flat rack, which the type of the v2 slot cannot express.
                Reflect.set(draft, 'yeast', {
                    schemaVersion: 1,
                    processors: { legacy: { deleted: false, value: processor('legacy') } },
                });
            });
            setActiveYeastDevice(TARGET_DEVICE);
            yeastStore.hydrate();
            expect(viewedProcessors()).toEqual([]);

            commitInOneTransaction(() => {
                yeastStore.set({ processors: [processor('edit')], uiLevel: 1 });
                setActiveYeastDevice(ACTIVE_DEVICE);
                expect(viewedProcessors().map((entry) => entry.id)).toEqual(['legacy']);
                yeastStore.set({ processors: viewedProcessors(), uiLevel: 1 });
            });

            expect(liveProcessorIds(TARGET_DEVICE)).toEqual(['edit']);
            expect(rackKeysInSlot()).toEqual([LEGACY_SHARED_RACK_DEVICE_ID, TARGET_DEVICE].sort());
        });

        describe('and the view returns to a device that has pending writes', () => {
            function viewedIds(): string[] {
                return viewedProcessors().map((entry) => entry.id);
            }

            beforeEach(() => {
                yeastStore.set({ processors: [processor('b1')], uiLevel: 1 });
                flushAutomergeStorageWrites();
                expect(liveProcessorIds(ACTIVE_DEVICE)).toEqual(['b1']);
            });

            it('shows the pending edit of the device it returns to, and persists it', () => {
                let viewedAfterReturn: string[] = [];
                commitInOneTransaction(() => {
                    yeastStore.set({ processors: [processor('b1'), processor('e1')], uiLevel: 1 });
                    setActiveYeastDevice(TARGET_DEVICE);
                    setActiveYeastDevice(ACTIVE_DEVICE);
                    viewedAfterReturn = viewedIds();
                });

                expect(viewedAfterReturn).toEqual(['b1', 'e1']);
                expect(liveProcessorIds(ACTIVE_DEVICE)).toEqual(['b1', 'e1']);
            });

            it('keeps a processor removed earlier in the transaction removed when the view returns and writes again', () => {
                let viewedAfterReturn: string[] = [];
                commitInOneTransaction(() => {
                    yeastStore.set({ processors: [], uiLevel: 1 });
                    setActiveYeastDevice(TARGET_DEVICE);
                    setActiveYeastDevice(ACTIVE_DEVICE);
                    viewedAfterReturn = viewedIds();
                    yeastStore.set({ processors: [...viewedProcessors(), processor('z')], uiLevel: 1 });
                });

                expect(viewedAfterReturn).toEqual([]);
                expect(liveProcessorIds(ACTIVE_DEVICE)).toEqual(['z']);
            });

            it('shows a rack written for a device as soon as the view moves to it', () => {
                let viewedAfterSwitch: string[] = [];
                commitInOneTransaction(() => {
                    writeYeastRackForDevice(REFUSED_DEVICE, [processor('c1'), processor('c2')]);
                    setActiveYeastDevice(REFUSED_DEVICE);
                    viewedAfterSwitch = viewedIds();
                });

                expect(viewedAfterSwitch).toEqual(['c1', 'c2']);
                expect(liveProcessorIds(REFUSED_DEVICE)).toEqual(['c1', 'c2']);
            });
        });

        it('reads a device write inside its own owner even when another owner holds the visible write', () => {
            let readInOwner: string[] = [];
            const owner = runWithAutomergeStorageTransaction(undefined, () => {
                writeYeastRackForDevice(TARGET_DEVICE, targetRackPlus('owned'));
            });
            // A later unscoped write on the view is now the visible one; it journals no write for TARGET.
            yeastStore.set({ processors: [processor('b1'), processor('other')], uiLevel: 1 });

            owner.scope(() => {
                readInOwner = readYeastRack(TARGET_DEVICE).processors.map((entry) => entry.id);
            });
            owner.abort();

            expect(readInOwner).toEqual(['base', 'owned']);
        });

        it('replays every owner write to a device even when an older owner writes again elsewhere', () => {
            const first = runWithAutomergeStorageTransaction(undefined, () => {
                writeYeastRackForDevice(TARGET_DEVICE, targetRackPlus('a1'));
            });
            const second = runWithAutomergeStorageTransaction(undefined, () => {
                // Built from the stored rack, not read inside B: B never sees A's open edit, so it excludes `a1`.
                writeYeastRackForDevice(TARGET_DEVICE, [processor('base'), processor('b')]);
            });
            // The first owner's later write is to another device, so its journal is the newest by revision;
            // the authoring sequence still puts its TARGET write before the second owner's.
            first.scope(() => {
                writeYeastRackForDevice(REFUSED_DEVICE, [processor('other')]);
            });

            const read = readYeastRack(TARGET_DEVICE).processors.map((entry) => entry.id);
            first.abort();
            second.abort();

            expect(read).toEqual(['base', 'b', 'a1']);
        });

        it('does not let an owner author over the uncommitted rack edit of another open owner', () => {
            const first = runWithAutomergeStorageTransaction(undefined, () => {
                writeYeastRackForDevice(TARGET_DEVICE, [{ ...processor('base'), params: { gain: 9 } }]);
            });
            const second = runWithAutomergeStorageTransaction(undefined, () => {
                const rack = readYeastRack(TARGET_DEVICE).processors;
                writeYeastRackForDevice(
                    TARGET_DEVICE,
                    rack.map((entry) => ({ ...entry, name: 'renamed' }))
                );
            });

            first.abort();
            second.commit();
            flushAutomergeStorageWrites();

            const committed = document.yeast?.racks[TARGET_DEVICE]?.processors.base?.value;
            expect(committed?.name).toBe('renamed');
            expect(committed?.params ?? {}).toEqual({});
        });

        it('keeps the processors of every rack in a whole-project read made inside an owner, whatever another owner removed', () => {
            // `reconcileYeastGrooveAssignments` builds its live-consumer set from `readAllYeastRacks`; a
            // groove processor another open owner removed must still count as live inside this owner.
            const remover = runWithAutomergeStorageTransaction(undefined, () => {
                writeYeastRackForDevice(TARGET_DEVICE, []);
            });
            let liveInsideOtherOwner: string[] = [];
            const reader = runWithAutomergeStorageTransaction(undefined, () => {
                liveInsideOtherOwner = readAllYeastRacks().flatMap((rack) => rack.processors.map((entry) => entry.id));
            });
            const liveOutsideEveryOwner = readAllYeastRacks().flatMap((rack) =>
                rack.processors.map((entry) => entry.id)
            );

            remover.abort();
            reader.abort();
            flushAutomergeStorageWrites();

            expect(liveInsideOtherOwner).toContain('base');
            // Outside every owner the pending removal is what is showing.
            expect(liveOutsideEveryOwner).not.toContain('base');
            expect(liveProcessorIds(TARGET_DEVICE)).toEqual(['base']);
        });

        it('lists a device whose only rack is a pending write, from outside the owner that wrote it', () => {
            const owner = runWithAutomergeStorageTransaction(undefined, () => {
                writeYeastRackForDevice(REFUSED_DEVICE, [processor('copied')]);
            });

            const listed = readAllYeastRackEntries().map((entry) => entry.deviceId);
            owner.abort();

            expect(listed).toContain(REFUSED_DEVICE);
            expect(readAllYeastRackEntries().map((entry) => entry.deviceId)).not.toContain(REFUSED_DEVICE);
        });

        it('still serves the pending edit of the device the view left', () => {
            let readWhileOpen: string[] = [];
            const owner = runWithAutomergeStorageTransaction(undefined, () => {
                yeastStore.set({ processors: [processor('edit')], uiLevel: 1 });
                setActiveYeastDevice(TARGET_DEVICE);
                // The pending journal belongs to the open owner, so it is read inside it.
                readWhileOpen = readYeastRack(ACTIVE_DEVICE).processors.map((entry) => entry.id);
            });

            expect(readWhileOpen).toEqual(['edit']);
            owner.commit();
            flushAutomergeStorageWrites();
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
