import { describe, expect, it, vi } from 'vitest';

const { mockLoad, mockSave, mockChange, mockSanitize, mockCompare } = vi.hoisted(() => ({
    mockLoad: vi.fn(),
    mockSave: vi.fn(() => new Uint8Array([99])),
    mockChange: vi.fn((doc: unknown, fn: (draft: unknown) => void) => {
        fn(doc);
        return doc;
    }),
    mockSanitize: vi.fn(),
    mockCompare: vi.fn((left: string, right: string) => left.localeCompare(right)),
}));

vi.mock('@automerge/automerge', () => ({
    load: mockLoad,
    save: mockSave,
    change: mockChange,
}));

vi.mock('../../models/ActionHistoryState', () => ({
    sanitize_action_history_state: mockSanitize,
}));

vi.mock('../crdtPersistence/compareIncrementalKeys', () => ({
    compareIncrementalKeys: mockCompare,
}));

import { sanitizePersistedActionHistoryBundle } from '../sanitizePersistedActionHistoryBundle';

function makeBundle(entries: Array<[string, Uint8Array]>): Map<string, Uint8Array> {
    return new Map(entries);
}

describe('sanitizePersistedActionHistoryBundle', () => {
    it('returns unchanged bundle when no documents have action history', () => {
        const bundle = makeBundle([['doc-1', new Uint8Array([1])]]);
        mockLoad.mockReturnValue({ actionHistory: undefined });

        const result = sanitizePersistedActionHistoryBundle({ bundle });

        expect(result.changed).toBe(false);
        expect(result.bundle).toBe(bundle);
    });

    it('returns unchanged bundle when action history is already sanitized (no change)', () => {
        const bundle = makeBundle([['doc-1', new Uint8Array([1])]]);
        const existingHistory = { entries: [], maxSize: 100 };
        mockLoad.mockReturnValue({ actionHistory: existingHistory });
        mockSanitize.mockReturnValue(existingHistory);

        const result = sanitizePersistedActionHistoryBundle({ bundle });

        expect(result.changed).toBe(false);
        expect(result.bundle).toBe(bundle);
    });

    it('sanitizes and re-saves the document when action history needs correction', () => {
        const bundle = makeBundle([['doc-1', new Uint8Array([1])]]);
        const dirtyHistory = { entries: [null, { id: 'a' }], maxSize: 100 };
        const cleanHistory = { entries: [{ id: 'a' }], maxSize: 100 };
        mockLoad.mockReturnValue({ actionHistory: dirtyHistory });
        mockSanitize.mockReturnValue(cleanHistory);

        const result = sanitizePersistedActionHistoryBundle({ bundle });

        expect(result.changed).toBe(true);
        expect(result.bundle).not.toBe(bundle);
        expect(result.bundle.get('doc-1')).toEqual(new Uint8Array([99]));
        expect(mockSave).toHaveBeenCalledTimes(1);
        expect(mockChange).toHaveBeenCalledTimes(1);
    });

    it('folds incremental snapshots in sorted key order before checking action history', () => {
        const bundle = makeBundle([
            ['doc-1', new Uint8Array([1])],
            ['doc-1:incremental:2', new Uint8Array([2])],
            ['doc-1:incremental:1', new Uint8Array([3])],
        ]);
        mockLoad.mockClear();
        mockLoad.mockReturnValue({ actionHistory: undefined });

        sanitizePersistedActionHistoryBundle({ bundle });

        expect(mockLoad).toHaveBeenCalledTimes(1);
        expect(mockLoad).toHaveBeenCalledWith(new Uint8Array([1, 3, 2]));
    });

    it('deletes incremental keys when the document is changed', () => {
        const bundle = makeBundle([
            ['doc-1', new Uint8Array([1])],
            ['doc-1:incremental:1', new Uint8Array([2])],
        ]);
        const dirtyHistory = { entries: [null] };
        const cleanHistory = { entries: [] };
        const doc = { actionHistory: dirtyHistory };
        mockLoad.mockReturnValue(doc);
        mockSanitize.mockReturnValue(cleanHistory);

        const result = sanitizePersistedActionHistoryBundle({ bundle });

        expect(result.changed).toBe(true);
        expect(result.bundle.has('doc-1:incremental:1')).toBe(false);
        expect(result.bundle.has('doc-1')).toBe(true);
    });

    it('processes multiple documents independently', () => {
        const bundle = makeBundle([
            ['doc-1', new Uint8Array([1])],
            ['doc-2', new Uint8Array([2])],
        ]);
        const dirtyHistory = { entries: [null] };
        const cleanHistory = { entries: [] };
        mockLoad.mockReturnValueOnce({ actionHistory: dirtyHistory }).mockReturnValueOnce({ actionHistory: undefined });
        mockSanitize.mockReturnValue(cleanHistory);

        const result = sanitizePersistedActionHistoryBundle({ bundle });

        expect(result.changed).toBe(true);
        // doc-1 was changed, doc-2 was not
        expect(result.bundle.get('doc-1')).toEqual(new Uint8Array([99]));
    });

    it('isolates corrupt non-root base and incremental records while keeping changed false when healthy docs are unchanged', () => {
        const rootBytes = new Uint8Array([1]);
        const badBase = new Uint8Array([9, 9]);
        const badInc = new Uint8Array([8, 8]);
        const bundle = makeBundle([
            ['root', rootBytes],
            ['branch_bad', badBase],
            ['branch_bad:incremental:1-0', badInc],
        ]);
        mockLoad.mockImplementation((bytes: Uint8Array) => {
            if (bytes[0] === 9) {
                throw new Error('corrupt base');
            }
            return { actionHistory: undefined };
        });

        const result = sanitizePersistedActionHistoryBundle({ bundle });

        expect(result.changed).toBe(false);
        expect(result.bundle).toEqual(new Map([['root', rootBytes]]));
        expect(result.unreadableRecords).toEqual(
            new Map([
                ['branch_bad', badBase],
                ['branch_bad:incremental:1-0', badInc],
            ])
        );
        expect(result.unreadableDocuments).toEqual([
            {
                docId: 'branch_bad',
                keys: ['branch_bad', 'branch_bad:incremental:1-0'],
                reason: 'corrupt-document',
            },
        ]);
    });

    it('isolates corrupt non-root incrementals together with their base document', () => {
        const rootBytes = new Uint8Array([1]);
        const baseBytes = new Uint8Array([2]);
        const badInc = new Uint8Array([3]);
        const bundle = makeBundle([
            ['root', rootBytes],
            ['branch_inc', baseBytes],
            ['branch_inc:incremental:1-0', badInc],
        ]);
        mockLoad.mockImplementation((bytes: Uint8Array) => {
            if (bytes.length === 2 && bytes[0] === 2 && bytes[1] === 3) {
                throw new Error('corrupt incremental');
            }
            return { actionHistory: undefined };
        });

        const result = sanitizePersistedActionHistoryBundle({ bundle });

        expect(result.changed).toBe(false);
        expect(result.bundle).toEqual(new Map([['root', rootBytes]]));
        expect(result.unreadableDocuments).toEqual([
            {
                docId: 'branch_inc',
                keys: ['branch_inc', 'branch_inc:incremental:1-0'],
                reason: 'corrupt-document',
            },
        ]);
    });

    it('isolates orphan non-root incrementals and still throws for corrupt or orphan root records', () => {
        const orphanBundle = makeBundle([
            ['root', new Uint8Array([1])],
            ['branch_orphan:incremental:1-0', new Uint8Array([2])],
        ]);
        mockLoad.mockReturnValue({ actionHistory: undefined });

        const orphanResult = sanitizePersistedActionHistoryBundle({ bundle: orphanBundle });
        expect(orphanResult.bundle).toEqual(new Map([['root', new Uint8Array([1])]]));
        expect(orphanResult.unreadableDocuments).toEqual([
            {
                docId: 'branch_orphan',
                keys: ['branch_orphan:incremental:1-0'],
                reason: 'orphan-incremental',
            },
        ]);

        mockLoad.mockImplementationOnce(() => {
            throw new Error('corrupt root');
        });
        expect(() =>
            sanitizePersistedActionHistoryBundle({ bundle: makeBundle([['root', new Uint8Array([9])]]) })
        ).toThrow('corrupt root');

        expect(() =>
            sanitizePersistedActionHistoryBundle({
                bundle: makeBundle([['root:incremental:1-0', new Uint8Array([9])]]),
            })
        ).toThrow('missing base document root');
    });
});
