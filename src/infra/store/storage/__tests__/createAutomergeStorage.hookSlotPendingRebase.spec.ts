import { change, getHeads, from, type Doc } from '@automerge/automerge';
import { afterEach, describe, expect, it } from 'vitest';

import {
    configureAutomergeStoragePort,
    countPendingAutomergeStorageWrites,
    createAutomergeStorage,
    flushAutomergeStorageWrites,
} from '../createAutomergeStorage';

type Row = { id: string; name: string; state: string };
type RowSlot = { rows: Row[]; mode: string };
type RootDocument = Record<string, unknown>;
type TestPort = NonNullable<Parameters<typeof configureAutomergeStoragePort>[0]>;

function row(id: string, name = id, state = 'idle'): Row {
    return { id, name, state };
}

function isRowSlot(value: unknown): value is RowSlot {
    return (
        typeof value === 'object' && value !== null && 'rows' in value && Array.isArray(value.rows) && 'mode' in value
    );
}

function readSlot(root: RootDocument): RowSlot {
    const slot = root.slot;
    if (!isRowSlot(slot)) {
        throw new Error('Expected the document to hold the row slot');
    }
    return slot;
}

function createDocumentPort(initial: RootDocument) {
    let doc: Doc<RootDocument> = from<RootDocument>(initial);
    const port: TestPort = {
        getDoc: () => doc,
        getDocHeads: () => getHeads(doc),
        getSemanticMessage: () => undefined,
        hasDoc: (docId: string) => docId === 'root',
        mutateDoc: ({ changeFn }) => {
            doc = change(doc, (draft) => changeFn(draft));
        },
    };
    return {
        port,
        readRows: (): Row[] => structuredClone(readSlot(doc).rows),
        applyPeerChange: (changeFn: (rows: Row[], slot: RowSlot) => void): void => {
            doc = change(doc, (draft) => {
                const slot = readSlot(draft);
                changeFn(slot.rows, slot);
            });
        },
    };
}

// The slot's mutation hook owns its write, as the track store's does, so the
// pending write cannot be replayed through the ordinary reconcile.
function createHookSlotStorage() {
    return createAutomergeStorage<RowSlot>('root', 'slot', {
        toCrdt: ({ rows, mode }) => ({ rows, mode }),
        hydrateMissing: () => ({ rows: [], mode: 'a' }),
        mutateCrdtWithMetadata: ({ value, baseValue, reconcile }) => {
            reconcile(value, baseValue);
        },
    });
}

function openPendingWrite(edit: (current: RowSlot) => RowSlot) {
    const document = createDocumentPort({ slot: { rows: [row('a'), row('b'), row('c')], mode: 'a' } });
    configureAutomergeStoragePort(document.port);
    const storage = createHookSlotStorage();
    storage.hydrate?.();
    const current = storage.get();
    if (!current) {
        throw new Error('Expected the store to hold a value');
    }
    storage.set(edit(current));
    expect(countPendingAutomergeStorageWrites()).toBe(1);
    return { document, storage };
}

function visibleRows(storage: ReturnType<typeof createHookSlotStorage>): Row[] {
    return storage.get()?.rows ?? [];
}

afterEach(() => {
    flushAutomergeStorageWrites();
    configureAutomergeStoragePort(null);
});

describe('metadata mutation without decoded authority', () => {
    it('validates before the hook, skips its pre-decode, and still decodes committed state', () => {
        const document = createDocumentPort({ slot: { rows: [row('a')], mode: 'a' } });
        configureAutomergeStoragePort(document.port);
        const calls: string[] = [];
        const storage = createAutomergeStorage<RowSlot>('root', 'slot', {
            fromCrdt: (value) => {
                calls.push('decode');
                return value;
            },
            validateBeforeMutation: () => calls.push('validate'),
            mutateCrdtWithMetadata: {
                withoutDecodedAuthority: (input) => {
                    calls.push('mutate');
                    expect(input).not.toHaveProperty('authorityValue');
                    input.reconcile(input.value, input.baseValue);
                },
            },
        });
        expect(storage.hydrate?.()).toBe(true);
        calls.length = 0;
        storage.set({ rows: [row('a', 'edited')], mode: 'a' });
        flushAutomergeStorageWrites();
        const validation = calls.indexOf('validate');
        expect(validation).toBeGreaterThanOrEqual(0);
        expect(calls.slice(validation, validation + 2)).toEqual(['validate', 'mutate']);
        expect(calls.slice(validation + 2)).toContain('decode');
        expect(document.readRows()).toEqual([row('a', 'edited')]);
    });
});

describe('createAutomergeStorage rebasing a pending write in a slot whose mutation hook owns its write', () => {
    it('keeps a pending edit of one row when a peer changes another row', () => {
        const { document, storage } = openPendingWrite((current) => ({
            ...current,
            rows: current.rows.map((candidate) => (candidate.id === 'a' ? { ...candidate, state: 'busy' } : candidate)),
        }));

        document.applyPeerChange((rows) => {
            const peerRow = rows[1];
            if (peerRow) {
                peerRow.name = 'renamed by peer';
            }
        });
        expect(storage.hydrate?.()).toBe(true);

        expect(visibleRows(storage)).toEqual([row('a', 'a', 'busy'), row('b', 'renamed by peer'), row('c')]);
        flushAutomergeStorageWrites();
        expect(document.readRows()).toEqual([row('a', 'a', 'busy'), row('b', 'renamed by peer'), row('c')]);
    });

    it('keeps a pending removal and a pending add when a peer changes another row', () => {
        const { document, storage } = openPendingWrite((current) => ({
            ...current,
            rows: [...current.rows.filter((candidate) => candidate.id !== 'a'), row('local')],
        }));

        document.applyPeerChange((rows) => {
            const peerRow = rows[1];
            if (peerRow) {
                peerRow.name = 'renamed by peer';
            }
        });
        storage.hydrate?.();

        expect(visibleRows(storage)).toEqual([row('b', 'renamed by peer'), row('c'), row('local')]);
    });

    it('keeps the position of a row the pending write inserted in the middle', () => {
        const { document, storage } = openPendingWrite((current) => ({
            ...current,
            rows: [...current.rows.slice(0, 1), row('local'), ...current.rows.slice(1)],
        }));

        document.applyPeerChange((rows) => {
            const peerRow = rows[1];
            if (peerRow) {
                peerRow.name = 'renamed by peer';
            }
        });
        storage.hydrate?.();

        const expected = [row('a'), row('local'), row('b', 'renamed by peer'), row('c')];
        expect(visibleRows(storage)).toEqual(expected);
        flushAutomergeStorageWrites();
        expect(document.readRows()).toEqual(expected);
    });

    it('keeps a row the pending write inserted at the start first', () => {
        const { document, storage } = openPendingWrite((current) => ({
            ...current,
            rows: [row('local'), ...current.rows],
        }));

        document.applyPeerChange((rows) => {
            const peerRow = rows[1];
            if (peerRow) {
                peerRow.name = 'renamed by peer';
            }
        });
        storage.hydrate?.();

        expect(visibleRows(storage)).toEqual([row('local'), row('a'), row('b', 'renamed by peer'), row('c')]);
    });

    it('takes the peer row, losing the local state edit, when both sides changed the same row', () => {
        const { document, storage } = openPendingWrite((current) => ({
            ...current,
            rows: current.rows.map((candidate) => (candidate.id === 'a' ? { ...candidate, state: 'busy' } : candidate)),
        }));

        document.applyPeerChange((rows) => {
            const peerRow = rows[0];
            if (peerRow) {
                peerRow.name = 'renamed by peer';
            }
        });
        storage.hydrate?.();

        expect(visibleRows(storage)).toEqual([row('a', 'renamed by peer', 'idle'), row('b'), row('c')]);
    });

    it('keeps the peer row, renamed, when the pending write removed it', () => {
        const { document, storage } = openPendingWrite((current) => ({
            ...current,
            rows: current.rows.filter((candidate) => candidate.id !== 'a'),
        }));

        document.applyPeerChange((rows) => {
            const peerRow = rows[0];
            if (peerRow) {
                peerRow.name = 'renamed by peer';
            }
        });
        storage.hydrate?.();

        expect(visibleRows(storage)).toEqual([row('a', 'renamed by peer'), row('b'), row('c')]);
    });

    it('places a pending insert after its predecessor when a peer inserts a row at the front', () => {
        const { document, storage } = openPendingWrite((current) => ({
            ...current,
            rows: [...current.rows.slice(0, 1), row('local'), ...current.rows.slice(1)],
        }));

        document.applyPeerChange((rows) => {
            rows.splice(0, 0, row('x'));
        });
        storage.hydrate?.();

        expect(visibleRows(storage)).toEqual([row('x'), row('a'), row('local'), row('b'), row('c')]);
    });

    it('places a pending insert after the nearest surviving predecessor when a peer deletes its neighbour', () => {
        const { document, storage } = openPendingWrite((current) => ({
            ...current,
            rows: [...current.rows.slice(0, 2), row('local'), ...current.rows.slice(2)],
        }));

        document.applyPeerChange((rows) => {
            rows.splice(1, 1);
        });
        storage.hydrate?.();

        expect(visibleRows(storage)).toEqual([row('a'), row('local'), row('c')]);
    });

    it('keeps a row gone that a peer deleted while the pending write edited it', () => {
        const { document, storage } = openPendingWrite((current) => ({
            ...current,
            rows: current.rows.map((candidate) => (candidate.id === 'a' ? { ...candidate, state: 'busy' } : candidate)),
        }));

        document.applyPeerChange((rows) => {
            rows.splice(0, 1);
        });
        storage.hydrate?.();

        expect(visibleRows(storage)).toEqual([row('b'), row('c')]);
    });

    it('keeps the document list whole when a peer adds a row with a duplicate id', () => {
        const { document, storage } = openPendingWrite((current) => ({
            ...current,
            rows: current.rows.map((candidate) => (candidate.id === 'a' ? { ...candidate, state: 'busy' } : candidate)),
        }));

        document.applyPeerChange((rows) => {
            rows.push(row('b', 'duplicate of b'));
        });
        storage.hydrate?.();

        expect(visibleRows(storage)).toEqual([row('a'), row('b'), row('c'), row('b', 'duplicate of b')]);
    });

    it('takes the peer value of a scalar the pending write left unchanged', () => {
        const { document, storage } = openPendingWrite((current) => ({
            ...current,
            rows: current.rows.map((candidate) => (candidate.id === 'a' ? { ...candidate, state: 'busy' } : candidate)),
        }));

        document.applyPeerChange((_rows, slot) => {
            slot.mode = 'peer';
        });
        storage.hydrate?.();

        expect(storage.get()?.mode).toBe('peer');
        expect(visibleRows(storage)[0]).toEqual(row('a', 'a', 'busy'));
    });

    it('keeps a scalar both sides changed as the pending write', () => {
        const { document, storage } = openPendingWrite((current) => ({ ...current, mode: 'local' }));

        document.applyPeerChange((_rows, slot) => {
            slot.mode = 'peer';
        });
        storage.hydrate?.();

        expect(storage.get()?.mode).toBe('local');
    });
});
