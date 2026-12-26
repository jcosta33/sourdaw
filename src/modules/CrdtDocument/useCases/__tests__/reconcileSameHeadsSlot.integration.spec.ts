import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createAutomergeStorage, flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { defaultMidiStoreState, midiStore } from '#/modules/MIDI/stores';
import { setNoteVelocity } from '#/modules/MIDI/useCases';

import { automergeRepository } from '../../repositories/automergeRepository';
import { registerCrdtStorageRuntime } from '../registerCrdtStorageRuntime';

function createRequiredAdapter<TData>(key: string) {
    const adapter = createAutomergeStorage<TData>('root', key);
    const { hydrate, setProjected } = adapter;
    if (!hydrate || !setProjected) {
        throw new Error(`Expected Automerge storage adapter for ${key} to support hydrate and setProjected`);
    }
    return {
        get: () => adapter.get(),
        set: (value: TData | null) => adapter.set(value),
        hydrate: () => hydrate.call(adapter),
        setProjected: (value: TData | null) => setProjected.call(adapter, value),
        registerInboundProjector: (
            projector: NonNullable<Parameters<NonNullable<typeof adapter.registerInboundProjector>>[0]>
        ) => adapter.registerInboundProjector?.(projector),
    };
}

describe('createAutomergeStorage same-heads integration with midiStore', () => {
    beforeAll(() => {
        registerProjectSlotProjections();
        registerCrdtStorageRuntime();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        flushAutomergeStorageWrites();
    });

    it('emits only one midiStore notification wave per velocity edit when heads are unchanged', () => {
        automergeRepository.createProject('same-heads-midi');
        flushAutomergeStorageWrites();
        midiStore.set({
            ...defaultMidiStoreState,
            notesByClipId: {
                c1: [
                    { id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 100 },
                    { id: 'n2', pitch: 62, startBeat: 1, duration: 0.5, velocity: 90 },
                ],
                c2: [{ id: 'n3', pitch: 64, startBeat: 0, duration: 0.5, velocity: 80 }],
            },
        });
        flushAutomergeStorageWrites();

        let notifications = 0;
        const unsubscribe = midiStore.subscribe(() => {
            notifications += 1;
        });
        try {
            setNoteVelocity('c1', 'n1', 55);
            flushAutomergeStorageWrites();

            expect(notifications).toBe(1);
            expect(midiStore.value?.notesByClipId.c1?.[0]?.velocity).toBe(55);
            const docMidi = automergeRepository.getDoc<{ midi: { notesByClipId: { c1: { velocity: number }[] } } }>(
                'root'
            )?.midi;
            expect(docMidi?.notesByClipId.c1[0]?.velocity).toBe(55);
        } finally {
            unsubscribe();
        }
    });

    it('falls back to full reconcile when document heads move before flush and preserves peer edits (#4858)', () => {
        automergeRepository.createProject('moved-heads-midi');
        flushAutomergeStorageWrites();
        midiStore.set({
            ...defaultMidiStoreState,
            notesByClipId: {
                c1: [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 100 }],
                c2: [{ id: 'n2', pitch: 64, startBeat: 0, duration: 0.5, velocity: 80 }],
            },
        });
        flushAutomergeStorageWrites();

        setNoteVelocity('c1', 'n1', 50);
        // Simulate a concurrent document change moving heads before the rAF flush lands.
        automergeRepository.changeDoc<{ midi: { notesByClipId: { c2: { velocity: number }[] } } }>('root', (doc) => {
            doc.midi.notesByClipId.c2[0]!.velocity = 123;
        });
        flushAutomergeStorageWrites();

        const docMidi = automergeRepository.getDoc<{
            midi: { notesByClipId: { c1: { velocity: number }[]; c2: { velocity: number }[] } };
        }>('root')?.midi;
        expect(docMidi?.notesByClipId.c1[0]?.velocity).toBe(50);
        expect(docMidi?.notesByClipId.c2[0]?.velocity).toBe(123);
    });

    it('clears same-heads trust on setProjected so the next commit falls back to full decode and preserves #4858 (B1)', () => {
        automergeRepository.createProject('set-projected-clears-same-heads');
        flushAutomergeStorageWrites();
        automergeRepository.changeDoc<{ projSlot?: { a: number; b: number } }>('root', (doc) => {
            doc.projSlot = { a: 999, b: 1 };
        });
        const adapter = createRequiredAdapter<{ a: number; b: number }>('projSlot');
        adapter.hydrate();

        adapter.setProjected({ a: 0, b: 1 });
        adapter.set({ a: 0, b: 2 });
        flushAutomergeStorageWrites();

        expect(automergeRepository.getDoc<{ projSlot: { a: number; b: number } }>('root')?.projSlot).toStrictEqual({
            a: 999,
            b: 2,
        });
        expect(adapter.get()).toStrictEqual({ a: 999, b: 2 });

        adapter.setProjected(null);
        adapter.set({ a: 7, b: 8 });
        flushAutomergeStorageWrites();
        expect(automergeRepository.getDoc<{ projSlot: { a: number; b: number } }>('root')?.projSlot).toStrictEqual({
            a: 7,
            b: 8,
        });
        expect(adapter.get()).toStrictEqual({ a: 7, b: 8 });
    });

    it('clears same-heads trust when registerInboundProjector rewrites committedCacheValue (B1)', () => {
        automergeRepository.createProject('projector-clears-same-heads');
        flushAutomergeStorageWrites();
        automergeRepository.changeDoc<{ guardSlot?: { a: number; b: number } }>('root', (doc) => {
            doc.guardSlot = { a: 10, b: 1 };
        });
        const adapter = createRequiredAdapter<{ a: number; b: number }>('guardSlot');
        adapter.hydrate();

        adapter.set({ a: 10, b: 2 });
        adapter.registerInboundProjector(({ value, purpose }) =>
            purpose === 'baseline' && value ? { ...value, a: 42 } : value
        );
        flushAutomergeStorageWrites();

        expect(automergeRepository.getDoc<{ guardSlot: { a: number; b: number } }>('root')?.guardSlot).toStrictEqual({
            a: 10,
            b: 2,
        });
    });

    it('does not mark a post-claim setProjected value as matching raw committed bytes (B2)', () => {
        automergeRepository.createProject('post-claim-set-projected');
        flushAutomergeStorageWrites();
        automergeRepository.changeDoc<{ claimSlot?: { a: number; b: number } }>('root', (doc) => {
            doc.claimSlot = { a: 1, b: 1 };
        });
        const adapter = createRequiredAdapter<{ a: number; b: number }>('claimSlot');
        adapter.hydrate();

        adapter.set({ a: 1, b: 2 });
        const unsub = automergeRepository.onChange((docId) => {
            if (docId === 'root') {
                adapter.setProjected({ a: 99, b: 2 });
            }
        });
        try {
            flushAutomergeStorageWrites();
        } finally {
            unsub();
        }

        expect(automergeRepository.getDoc<{ claimSlot: { a: number; b: number } }>('root')?.claimSlot).toStrictEqual({
            a: 1,
            b: 2,
        });
        adapter.set({ a: 99, b: 3 });
        flushAutomergeStorageWrites();
        expect(automergeRepository.getDoc<{ claimSlot: { a: number; b: number } }>('root')?.claimSlot).toStrictEqual({
            a: 99,
            b: 3,
        });
    });
});
