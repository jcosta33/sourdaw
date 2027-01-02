import { describe, expect, it } from 'vitest';

import { NAMED_PROJECT_KEY_PREFIX } from '../../models/ProjectData';
import {
    getRecentProjectBranchesKey,
    MAX_RECENT_PROJECT_BRANCHES_BYTES,
    parseRecentProjectBranches,
    RECENT_PROJECT_BRANCHES_FORMAT_VERSION,
    RECENT_PROJECT_BRANCHES_KEY_PREFIX,
} from '../RecentProjectBranches';

function validBundle(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        formatVersion: RECENT_PROJECT_BRANCHES_FORMAT_VERSION,
        projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa',
        updatedAt: 1_700_000_000_000,
        sdaw: new Uint8Array([1, 2, 3, 4]),
        branchState: { activeBranchId: 'main', branches: [] },
        ...overrides,
    };
}

describe('RecentProjectBranches', () => {
    it('uses a storage key prefix disjoint from named JSON project records', () => {
        const key = getRecentProjectBranchesKey(`${NAMED_PROJECT_KEY_PREFIX}123`);
        expect(key).toBe(`${RECENT_PROJECT_BRANCHES_KEY_PREFIX}${NAMED_PROJECT_KEY_PREFIX}123`);
        expect(key.startsWith(NAMED_PROJECT_KEY_PREFIX)).toBe(false);
    });

    it('returns none for null and undefined', () => {
        expect(parseRecentProjectBranches(null)).toEqual({ status: 'none' });
        expect(parseRecentProjectBranches(undefined)).toEqual({ status: 'none' });
    });

    it('returns ok for a valid v1 branch bundle', () => {
        const bundle = validBundle();
        expect(parseRecentProjectBranches(bundle)).toEqual({
            status: 'ok',
            record: bundle,
        });
    });

    it('returns too-new when formatVersion exceeds the supported version', () => {
        expect(parseRecentProjectBranches(validBundle({ formatVersion: 2 }))).toEqual({
            status: 'too-new',
            version: 2,
        });
        expect(parseRecentProjectBranches(validBundle({ formatVersion: 99 }))).toEqual({
            status: 'too-new',
            version: 99,
        });
    });

    it.each([
        ['primitive', 'bad'],
        ['array', []],
        ['Uint8Array root', new Uint8Array([1, 2])],
        ['Date root', new Date()],
        ['missing formatVersion', validBundle({ formatVersion: undefined })],
        ['zero formatVersion', validBundle({ formatVersion: 0 })],
        ['negative formatVersion', validBundle({ formatVersion: -1 })],
        ['non-integer formatVersion', validBundle({ formatVersion: 1.5 })],
        ['empty projectId', validBundle({ projectId: '' })],
        ['non-string projectId', validBundle({ projectId: 42 })],
        ['NaN updatedAt', validBundle({ updatedAt: Number.NaN })],
        ['Infinity updatedAt', validBundle({ updatedAt: Number.POSITIVE_INFINITY })],
        ['non-Uint8Array sdaw', validBundle({ sdaw: [1, 2, 3] })],
        ['ArrayBuffer sdaw', validBundle({ sdaw: new ArrayBuffer(4) })],
        ['empty sdaw', validBundle({ sdaw: new Uint8Array(0) })],
        ['null branchState', validBundle({ branchState: null })],
        ['array branchState', validBundle({ branchState: [] })],
        ['primitive branchState', validBundle({ branchState: 'main' })],
    ])('returns invalid for %s', (_label, input) => {
        expect(parseRecentProjectBranches(input)).toMatchObject({ status: 'invalid' });
    });

    it('rejects sdaw payloads exceeding MAX_RECENT_PROJECT_BRANCHES_BYTES', () => {
        const oversized = new Uint8Array(MAX_RECENT_PROJECT_BRANCHES_BYTES + 1);
        expect(parseRecentProjectBranches(validBundle({ sdaw: oversized }))).toMatchObject({
            status: 'invalid',
        });
    });
});
