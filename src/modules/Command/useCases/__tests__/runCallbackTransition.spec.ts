import { afterEach, describe, expect, it } from 'vitest';

import { createStore } from '#/infra/store/createStore';
import {
    configureAutomergeStoragePort,
    countPendingAutomergeStorageWrites,
    createAutomergeStorage,
    flushAutomergeStorageWrites,
    hasForeignPendingAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';

import { type CallbackUndoEntry } from '../../models/UndoEntry';
import { undoNavigationStore } from '../../stores/undoNavigationStore';
import { undoStore } from '../../stores/undoStore';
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
    storage.hydrate?.();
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
        undoStore.set({ past: [], future: [] });
    });

    it('commits CRDT store mutations synchronously and advances the replay revision on success', () => {
        const { doc, store } = createHarness();
        const revision = undoNavigationStore.value?.revision ?? 0;

        const applied = runCallbackTransition(() => {
            store.set({ tool: 'marquee' });
        }, UNDO_CONFLICT);

        expect(applied).toBe(true);
        expect(doc.editingTool).toEqual({ tool: 'marquee' });
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        expect(hasForeignPendingAutomergeStorageWrites('root')).toBe(false);
        expect(undoNavigationStore.value?.revision ?? 0).toBe(revision + 1);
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

    it('preserves deferred writes for { entry } without sibling observers and commits synchronously when a sibling observes', () => {
        const { doc, store } = createHarness();
        const plainEntry: CallbackUndoEntry = {
            id: 'plain',
            kind: 'callback',
            label: 'Plain',
            timestamp: 0,
            source: 'manual',
            undo: () => undefined,
            redo: () => undefined,
        };
        undoStore.set({ past: [plainEntry], future: [] });

        const deferredApplied = runCallbackTransition(
            () => {
                store.set({ tool: 'marquee' });
            },
            UNDO_CONFLICT,
            { entry: plainEntry }
        );
        expect(deferredApplied).toBe(true);
        expect(doc.editingTool).toEqual({ tool: 'select' });
        expect(countPendingAutomergeStorageWrites()).toBe(1);
        flushAutomergeStorageWrites();
        expect(doc.editingTool).toEqual({ tool: 'marquee' });
        expect(countPendingAutomergeStorageWrites()).toBe(0);

        const siblingObserver: CallbackUndoEntry = {
            id: 'observer',
            kind: 'callback',
            label: 'Observer',
            timestamp: 0,
            source: 'manual',
            undo: () => undefined,
            redo: () => undefined,
            prepareSiblingReplay: () => undefined,
        };
        undoStore.set({ past: [siblingObserver, plainEntry], future: [] });

        const syncApplied = runCallbackTransition(
            () => {
                store.set({ tool: 'pencil' });
            },
            UNDO_CONFLICT,
            { entry: plainEntry }
        );
        expect(syncApplied).toBe(true);
        expect(doc.editingTool).toEqual({ tool: 'pencil' });
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });
});
