import { describe, expect, it } from 'vitest';

import { decodePersistenceRecords } from '../decodePersistenceRecords';
import { encodePersistenceAuthority } from '../encodePersistenceAuthority';
import { PERSISTENCE_AUTHORITY_KEY } from '../persistenceAuthorityModel';

describe('decodePersistenceRecords', () => {
    it('decodes intact records and authority with no unreadable entries', () => {
        const authority = { epoch: 'epoch-1', revision: 4, rootLineage: 'main' };
        const result = decodePersistenceRecords(
            ['root', PERSISTENCE_AUTHORITY_KEY, 'branch_a', 'branch_a:incremental:1-0'],
            [new Uint8Array([1]), encodePersistenceAuthority(authority), new Uint8Array([2]), new Uint8Array([3])]
        );

        expect(result.authority).toEqual(authority);
        expect(result.bundle).toEqual(
            new Map([
                ['root', new Uint8Array([1])],
                ['branch_a', new Uint8Array([2])],
                ['branch_a:incremental:1-0', new Uint8Array([3])],
            ])
        );
        expect(result.unreadableRecords.size).toBe(0);
        expect(result.unreadableDocuments).toEqual([]);
    });

    it('isolates an entire non-root document group when any record is not a Uint8Array', () => {
        const invalidValue = { corrupted: true };
        const result = decodePersistenceRecords(
            ['root', 'branch_b', 'branch_b:incremental:2-0', 'branch_b:incremental:1-0', 'branch_ok'],
            [new Uint8Array([1]), new Uint8Array([2]), invalidValue, new Uint8Array([3]), new Uint8Array([4])]
        );

        expect(result.bundle).toEqual(
            new Map([
                ['root', new Uint8Array([1])],
                ['branch_ok', new Uint8Array([4])],
            ])
        );
        expect(result.unreadableRecords.get('branch_b')).toEqual(new Uint8Array([2]));
        expect(result.unreadableRecords.get('branch_b:incremental:2-0')).toBe(invalidValue);
        expect(result.unreadableRecords.get('branch_b:incremental:1-0')).toEqual(new Uint8Array([3]));
        expect(result.unreadableDocuments).toEqual([
            {
                docId: 'branch_b',
                keys: ['branch_b', 'branch_b:incremental:1-0', 'branch_b:incremental:2-0'],
                reason: 'invalid-record-value',
            },
        ]);
    });

    it('isolates orphan non-root incremental keys without a base document', () => {
        const result = decodePersistenceRecords(
            ['root', 'branch_orphan:incremental:2-0', 'branch_orphan:incremental:1-0'],
            [new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])]
        );

        expect(result.bundle).toEqual(new Map([['root', new Uint8Array([1])]]));
        expect(result.unreadableRecords).toEqual(
            new Map([
                ['branch_orphan:incremental:2-0', new Uint8Array([2])],
                ['branch_orphan:incremental:1-0', new Uint8Array([3])],
            ])
        );
        expect(result.unreadableDocuments).toEqual([
            {
                docId: 'branch_orphan',
                keys: ['branch_orphan:incremental:1-0', 'branch_orphan:incremental:2-0'],
                reason: 'orphan-incremental',
            },
        ]);
    });

    it('sorts unreadableDocuments by docId and rejects non-Uint8Array root records', () => {
        const nonRoot = decodePersistenceRecords(
            ['root', 'branch_z:incremental:1-0', 'branch_a'],
            [new Uint8Array([1]), new Uint8Array([2]), 'not-bytes']
        );
        expect(nonRoot.unreadableDocuments.map((entry) => entry.docId)).toEqual(['branch_a', 'branch_z']);

        expect(() => decodePersistenceRecords(['root'], [{ bad: true }])).toThrow(
            '[CrdtPersistence] Invalid persisted record at index 0'
        );
        expect(() =>
            decodePersistenceRecords(['root', 'root:incremental:1-0'], [new Uint8Array([1]), 'bad-chunk'])
        ).toThrow('[CrdtPersistence] Invalid persisted record at index 1');
    });

    it('rejects non-string keys', () => {
        expect(() => decodePersistenceRecords([42], [new Uint8Array([1])])).toThrow(
            '[CrdtPersistence] Invalid persisted key at index 0'
        );
    });
});
