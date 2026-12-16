import { afterEach, describe, expect, it } from 'vitest';

import { createStore } from '#/infra/store/createStore';
import {
    configureAutomergeStoragePort,
    countPendingAutomergeStorageWrites,
    createAutomergeStorage,
    flushAutomergeStorageWrites,
    hasForeignPendingAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';

import { runCallbackTransition } from '../runCallbackTransition';
import { UNDO_CONFLICT } from '../undoResult';

type StorageValue = { tool: string };

function createHarness(onMutateDoc?: () => void) {
    const doc: Record<string, unknown> = { editingTool: { tool: 'select' } };
    configureAutomergeStoragePort({
        getDoc: () => doc,
        getSemanticMessage: () => undefined,
        hasDoc: () => true,
        mutateDoc: ({ changeFn }) => {
            onMutateDoc?.();
            changeFn(doc);
        },
    });
    const storage = createAutomergeStorage<StorageValue>('root', 'editingTool');
    storage.hydrate();
    const store = createStore<StorageValue>({
        storage,
        initialData: { tool: 'select' },
    });
    return { doc, store };
}

describe('runCallbackTransition', () => {
    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
    });

    it('commits CRDT store mutations synchronously on success', () => {
        const { doc, store } = createHarness();

        const applied = runCallbackTransition(() => {
            store.set({ tool: 'marquee' });
        }, UNDO_CONFLICT);

        expect(applied).toBe(true);
        expect(doc.editingTool).toEqual({ tool: 'marquee' });
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        expect(hasForeignPendingAutomergeStorageWrites('root')).toBe(false);
    });

    it('aborts pending CRDT writes and leaves doc unchanged when callback returns rejectedSentinel', () => {
        const { doc, store } = createHarness();

        const applied = runCallbackTransition(() => {
            store.set({ tool: 'marquee' });
            return UNDO_CONFLICT;
        }, UNDO_CONFLICT);

        expect(applied).toBe(false);
        expect(doc.editingTool).toEqual({ tool: 'select' });
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        expect(hasForeignPendingAutomergeStorageWrites('root')).toBe(false);
    });

    it('aborts pending CRDT writes and rethrows when callback throws', () => {
        const { doc, store } = createHarness();

        expect(() =>
            runCallbackTransition(() => {
                store.set({ tool: 'marquee' });
                throw new Error('callback failed');
            }, UNDO_CONFLICT)
        ).toThrow('callback failed');

        expect(doc.editingTool).toEqual({ tool: 'select' });
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        expect(hasForeignPendingAutomergeStorageWrites('root')).toBe(false);
    });

    it('aborts pending CRDT writes and rethrows when transaction.commit() throws', () => {
        const { doc, store } = createHarness(() => {
            throw new Error('commit failed');
        });

        expect(() =>
            runCallbackTransition(() => {
                store.set({ tool: 'marquee' });
            }, UNDO_CONFLICT)
        ).toThrow('commit failed');

        expect(doc.editingTool).toEqual({ tool: 'select' });
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        expect(hasForeignPendingAutomergeStorageWrites('root')).toBe(false);
    });
});
