import { describe, expect, it } from 'vitest';

import { DEFAULT_PATCH, type GrinderPatch, type GrinderSnapshot } from '../GrinderPatch';
import { getAppliedGrinderSnapshotIndex } from '../getAppliedGrinderSnapshotIndex';

const clean: GrinderSnapshot = {
    id: 'clean',
    name: 'Clean',
    paramOverrides: { gain: 3 },
    bypassStates: { od1: false },
};
const drive: GrinderSnapshot = { id: 'drive', name: 'Drive', paramOverrides: { gain: 7 }, bypassStates: { od1: true } };
function patch(overrides: Partial<GrinderPatch> = {}): GrinderPatch {
    return {
        ...DEFAULT_PATCH,
        gain: 6,
        activeSnapshot: 0,
        snapshots: [clean, drive],
        prePedals: [{ id: 'od1', type: 'overdrive', enabled: false, params: {} }],
        postPedals: [],
        ...overrides,
    };
}

describe('getAppliedGrinderSnapshotIndex', () => {
    it('selects only the unique current match independently of the stale index', () => {
        expect(getAppliedGrinderSnapshotIndex(patch())).toBeNull();
        expect(getAppliedGrinderSnapshotIndex(patch({ gain: 3, activeSnapshot: 1 }))).toBe(0);
        expect(getAppliedGrinderSnapshotIndex(patch({ gain: 3, master: 9 }))).toBe(0);
        const pedal = { id: 'od1', type: 'overdrive' as const, enabled: true, params: {} };
        expect(getAppliedGrinderSnapshotIndex(patch({ gain: 7, activeSnapshot: 0, prePedals: [pedal] }))).toBe(1);
        expect(getAppliedGrinderSnapshotIndex(patch({ gain: 7, prePedals: [pedal], postPedals: [pedal] }))).toBeNull();
        expect(getAppliedGrinderSnapshotIndex(patch({ gain: 7, prePedals: [], postPedals: [pedal] }))).toBe(1);
        expect(getAppliedGrinderSnapshotIndex(patch({ gain: 7 }))).toBeNull();
    });
    it('refuses ties, empty criteria, invalid controls and unresolved pedals', () => {
        expect(
            getAppliedGrinderSnapshotIndex(patch({ gain: 3, snapshots: [clean, { ...clean, id: 'other' }] }))
        ).toBeNull();
        expect(getAppliedGrinderSnapshotIndex(patch({ snapshots: [clean, { ...drive, id: 'clean' }] }))).toBeNull();
        for (const snapshot of [
            { ...clean, paramOverrides: {}, bypassStates: {} },
            { ...clean, paramOverrides: { gain: NaN } },
            { ...clean, paramOverrides: { activeSnapshot: 0 } },
            { ...clean, paramOverrides: { missing: 1 } },
            { ...clean, bypassStates: { missing: false } },
            { ...clean, bypassStates: { '': false } },
        ]) {
            expect(getAppliedGrinderSnapshotIndex(patch({ gain: 3, snapshots: [snapshot] }))).toBeNull();
        }
    });
});
