import { describe, expect, it } from 'vitest';

import { getAppliedGrinderSnapshotIndex } from '../GrinderAppliedSnapshot';
import { DEFAULT_PATCH, type GrinderPatch, type GrinderSnapshot } from '../GrinderPatch';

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

function selected(current: GrinderPatch, base: GrinderPatch = patch()): number | null {
    return getAppliedGrinderSnapshotIndex(current, base);
}

describe('getAppliedGrinderSnapshotIndex', () => {
    it('selects only the unique current match independently of the stale index', () => {
        expect(selected(patch())).toBeNull();
        expect(selected(patch({ gain: 3, activeSnapshot: 1 }))).toBe(0);
        expect(selected(patch({ gain: 3, master: 9 }))).toBe(0);
        const pedal = { id: 'od1', type: 'overdrive' as const, enabled: true, params: {} };
        expect(selected(patch({ gain: 7, activeSnapshot: 0, prePedals: [pedal] }))).toBe(1);
        expect(selected(patch({ gain: 7, prePedals: [pedal], postPedals: [pedal] }))).toBe(1);
        expect(selected(patch({ gain: 7, prePedals: [pedal, pedal] }))).toBeNull();
        expect(
            selected(patch({ gain: 7, prePedals: [pedal] }), patch({ prePedals: [pedal], postPedals: [pedal] }))
        ).toBeNull();
        expect(selected(patch({ gain: 7, prePedals: [{ ...pedal, type: 'fuzz' }] }))).toBeNull();
        expect(
            selected(
                patch({ gain: 7, prePedals: [], postPedals: [pedal] }),
                patch({ prePedals: [], postPedals: [pedal] })
            )
        ).toBe(1);
        expect(selected(patch({ gain: 7, prePedals: [] }))).toBeNull();
        expect(selected(patch({ gain: 7 }))).toBeNull();
    });
    it('refuses ties, empty criteria, invalid controls and unresolved pedals', () => {
        expect(selected(patch({ gain: 3, snapshots: [clean, { ...clean, id: 'other' }] }))).toBeNull();
        expect(selected(patch({ snapshots: [clean, { ...drive, id: 'clean' }] }))).toBeNull();
        const invalidSnapshots: GrinderSnapshot[] = [
            { ...clean, paramOverrides: {}, bypassStates: {} },
            { ...clean, paramOverrides: { gain: NaN } },
            { ...clean, paramOverrides: { activeSnapshot: 0 } },
            { ...clean, paramOverrides: { missing: 1 } },
            { ...clean, bypassStates: { missing: false } },
            { ...clean, bypassStates: { '': false } },
        ];
        for (const snapshot of invalidSnapshots) {
            expect(selected(patch({ gain: 3, snapshots: [snapshot] }))).toBeNull();
        }
    });
});
