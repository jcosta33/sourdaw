import { change, clone, from, getConflicts, merge, type Doc } from '@automerge/automerge';
import { afterEach, describe, expect, it } from 'vitest';

import {
    configureAutomergeStoragePort,
    createAutomergeStoragePreview,
    flushAutomergeStorageWrites,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';

import { type MixerSnapshot } from '../../models/MixerSnapshotTypes';
import { createMixerSnapshotAutomergeStorage } from '../mixerSnapshotAutomergeStorage';

type Root = Record<string, unknown>;
type Port = NonNullable<Parameters<typeof configureAutomergeStoragePort>[0]>;

function peer(initial: Doc<Root>) {
    let doc = initial;
    const port: Port = {
        getDoc: () => doc,
        hasDoc: (id) => id === 'root',
        mutateDoc: ({ changeFn }) => {
            doc = change(doc, (draft) => changeFn(draft));
        },
    };
    return {
        port,
        getDoc: () => doc,
        replaceDoc: (next: Doc<Root>) => {
            doc = next;
        },
    };
}

function snapshot(id: string): MixerSnapshot {
    return {
        id,
        name: id,
        createdAt: 1,
        channels: [{ trackId: 'master', gain: 0.5, pan: 0, muted: false, soloed: false }],
    };
}

function write(doc: Doc<Root>, update: (values: MixerSnapshot[]) => MixerSnapshot[]) {
    const current = peer(doc);
    configureAutomergeStoragePort(current.port);
    const storage = createMixerSnapshotAutomergeStorage();
    storage.hydrate?.();
    storage.set({ snapshots: update(storage.get()?.snapshots ?? []) });
    flushAutomergeStorageWrites();
    return current.getDoc();
}

function read(doc: Doc<Root>) {
    const current = peer(doc);
    configureAutomergeStoragePort(current.port);
    const storage = createMixerSnapshotAutomergeStorage();
    storage.hydrate?.();
    return storage.get()?.snapshots ?? [];
}

describe('mixer snapshot CRDT authority', () => {
    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
    });

    it('projects an old root empty without writing a slot', () => {
        const populated = write(from<Root>({}), () => [snapshot('outgoing')]);
        const current = peer(populated);
        configureAutomergeStoragePort(current.port);
        const storage = createMixerSnapshotAutomergeStorage();
        storage.hydrate?.();
        expect(storage.get()?.snapshots).toEqual([snapshot('outgoing')]);
        current.replaceDoc(from<Root>({}));
        storage.hydrate?.();
        expect(storage.get()).toEqual({ snapshots: [] });
        expect(current.getDoc()).not.toHaveProperty('mixerSnapshots');
    });

    it.each(['left', 'right'] as const)(
        'retains concurrent first saves after merging %s first and a later write',
        (first) => {
            const base = from<Root>({});
            const left = write(clone(base), () => [snapshot('left')]);
            const right = write(clone(base), () => [snapshot('right')]);
            const merged = first === 'left' ? merge(left, right) : merge(right, left);
            expect(read(merged).map((value) => value.id)).toEqual(['left', 'right']);
            const updated = write(merged, (values) => [...values, snapshot('later')]);
            expect(read(updated).map((value) => value.id)).toEqual(['later', 'left', 'right']);
        }
    );

    it.each(['left', 'right'] as const)('keeps a deletion over a concurrent stale rename merging %s first', (first) => {
        const base = write(from<Root>({}), () => [snapshot('original')]);
        const deleted = write(clone(base), () => []);
        const renamed = write(clone(base), (values) => values.map((value) => ({ ...value, name: 'renamed' })));
        const merged = first === 'left' ? merge(deleted, renamed) : merge(renamed, deleted);
        expect(read(merged)).toEqual([]);
        const updated = write(merged, () => [snapshot('later')]);
        expect(read(updated).map((value) => value.id)).toEqual(['later']);
    });
    it('preserves the live conflict across an isolated preview and persists both first saves', () => {
        const base = from<Root>({});
        const left = write(clone(base), () => [snapshot('left')]);
        const right = write(clone(base), () => [snapshot('right')]);
        const current = peer(merge(left, right));
        configureAutomergeStoragePort(current.port);
        const storage = createMixerSnapshotAutomergeStorage();
        storage.hydrate?.();
        const preview = createAutomergeStoragePreview(new Map([['root', base]]));
        preview.scope(() => storage.get());
        preview.release();
        storage.set({ snapshots: [...storage.get()!.snapshots, snapshot('later')] });
        flushAutomergeStorageWrites();
        expect(read(current.getDoc()).map((value) => value.id)).toEqual(['later', 'left', 'right']);
    });
    it.each(['constructor', 'toString', '__proto__'])(
        'persists accepted ID %s across conflicting first writes and a later edit',
        (id) => {
            const base = from<Root>({});
            const left = write(clone(base), () => [snapshot(id)]);
            const right = write(clone(base), () => [snapshot('other')]);
            const merged = merge(left, right);
            expect(read(merged).map((value) => value.id)).toContain(id);
            const updated = write(merged, (values) =>
                values.map((value) => (value.id === id ? { ...value, name: 'updated' } : value))
            );
            expect(read(updated)).toContainEqual({ ...snapshot(id), name: 'updated' });
            expect(read(updated)).toContainEqual(snapshot('other'));
        }
    );

    it('refuses a malformed conflicting entity without collapsing the root or losing its raw value', () => {
        const base = from<Root>({});
        const left = write(clone(base), () => [snapshot('valid')]);
        const right = change(clone(base), (draft) => {
            draft.mixerSnapshots = { schemaVersion: 1, snapshots: { bad: null } };
        });
        const current = peer(merge(left, right));
        configureAutomergeStoragePort(current.port);
        const storage = createMixerSnapshotAutomergeStorage();
        expect(() => storage.hydrate?.()).toThrow('Invalid mixer snapshot CRDT conflict');
        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ snapshots: [snapshot('new')] });
        });
        expect(() => transaction.commit()).toThrow('Invalid mixer snapshot CRDT conflict');
        transaction.abort();
        const conflicts = getConflicts(current.getDoc(), 'mixerSnapshots');
        expect(Object.values(conflicts ?? {})).toContainEqual({ schemaVersion: 1, snapshots: { bad: null } });
        expect(Object.values(conflicts ?? {})).toHaveLength(2);
    });
});
