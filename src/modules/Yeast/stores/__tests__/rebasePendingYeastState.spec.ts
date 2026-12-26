import { describe, expect, it } from 'vitest';

import { type YeastProcessorInfo, type YeastState } from '../../models/YeastState';
import { rebasePendingYeastState, rebaseProcessors } from '../rebasePendingYeastState';

function arp(id: string, overrides: Partial<YeastProcessorInfo> = {}): YeastProcessorInfo {
    return {
        id,
        type: 'arpeggiator',
        name: `Arp ${id}`,
        bypassed: false,
        params: { rate_denom: 8, gate: 0.8 },
        ...overrides,
    };
}

function groove(id: string, overrides: Partial<YeastProcessorInfo> = {}): YeastProcessorInfo {
    return {
        id,
        type: 'groove',
        name: `Groove ${id}`,
        bypassed: false,
        ...overrides,
    };
}

describe('rebaseProcessors', () => {
    it('keeps a peer param addition and peer other-param edit alongside a local param edit', () => {
        const base = [arp('p1', { params: { rate_denom: 8, gate: 0.8 } })];
        const pending = [arp('p1', { params: { rate_denom: 14, gate: 0.8 } })];
        const hydrated = [arp('p1', { params: { rate_denom: 8, gate: 0.5, peer_param: 42 } })];

        const rebased = rebaseProcessors({ base, pending, hydrated });

        expect(rebased).toEqual([arp('p1', { params: { rate_denom: 14, gate: 0.5, peer_param: 42 } })]);
    });

    it('keeps a peer field edit alongside a local param edit, and a local field edit alongside a peer param edit', () => {
        const base = [arp('p1', { name: 'Original', bypassed: false, params: { rate_denom: 8, gate: 0.8 } })];
        const pendingWithParamEdit = [
            arp('p1', { name: 'Original', bypassed: false, params: { rate_denom: 14, gate: 0.8 } }),
        ];
        const hydratedWithFieldEdit = [
            arp('p1', { name: 'Peer Name', bypassed: true, params: { rate_denom: 8, gate: 0.8 } }),
        ];

        expect(rebaseProcessors({ base, pending: pendingWithParamEdit, hydrated: hydratedWithFieldEdit })).toEqual([
            arp('p1', { name: 'Peer Name', bypassed: true, params: { rate_denom: 14, gate: 0.8 } }),
        ]);

        const pendingWithFieldEdit = [
            arp('p1', { name: 'Local Name', bypassed: true, params: { rate_denom: 8, gate: 0.8 } }),
        ];
        const hydratedWithParamEdit = [
            arp('p1', { name: 'Original', bypassed: false, params: { rate_denom: 8, gate: 0.4, peer_param: 3 } }),
        ];

        expect(rebaseProcessors({ base, pending: pendingWithFieldEdit, hydrated: hydratedWithParamEdit })).toEqual([
            arp('p1', { name: 'Local Name', bypassed: true, params: { rate_denom: 8, gate: 0.4, peer_param: 3 } }),
        ]);
    });

    it('lets the local pending edit win on a same-param conflict', () => {
        const base = [arp('p1', { params: { rate_denom: 8, gate: 0.8 } })];
        const pending = [arp('p1', { params: { rate_denom: 14, gate: 0.8 } })];
        const hydrated = [arp('p1', { params: { rate_denom: 16, gate: 0.8 } })];

        expect(rebaseProcessors({ base, pending, hydrated })).toEqual([
            arp('p1', { params: { rate_denom: 14, gate: 0.8 } }),
        ]);
    });

    it('handles param deletions for both local and peer edits', () => {
        const base = [arp('p1', { params: { rate_denom: 8, gate: 0.8, swing: 0.2 } })];

        // Local deleted `swing`; peer edited `gate`.
        const localDelete = [arp('p1', { params: { rate_denom: 8, gate: 0.8 } })];
        const peerEditGate = [arp('p1', { params: { rate_denom: 8, gate: 0.5, swing: 0.2 } })];
        expect(rebaseProcessors({ base, pending: localDelete, hydrated: peerEditGate })).toEqual([
            arp('p1', { params: { rate_denom: 8, gate: 0.5 } }),
        ]);

        // Peer deleted `swing`; local edited `rate_denom`.
        const localEditRate = [arp('p1', { params: { rate_denom: 14, gate: 0.8, swing: 0.2 } })];
        const peerDeleteSwing = [arp('p1', { params: { rate_denom: 8, gate: 0.8 } })];
        expect(rebaseProcessors({ base, pending: localEditRate, hydrated: peerDeleteSwing })).toEqual([
            arp('p1', { params: { rate_denom: 14, gate: 0.8 } }),
        ]);

        // Peer deleted `swing`; local edited `swing` -> local edit wins.
        const localEditSwing = [arp('p1', { params: { rate_denom: 8, gate: 0.8, swing: 0.6 } })];
        expect(rebaseProcessors({ base, pending: localEditSwing, hydrated: peerDeleteSwing })).toEqual([
            arp('p1', { params: { rate_denom: 8, gate: 0.8, swing: 0.6 } }),
        ]);
    });

    it('lets peer deletion win over local edit when id sequence is unchanged', () => {
        const base = [arp('p1', { params: { rate_denom: 8 } }), arp('p2', { params: { rate_denom: 4 } })];
        const pending = [arp('p1', { params: { rate_denom: 14 } }), arp('p2', { params: { rate_denom: 4 } })];
        const hydrated = [arp('p2', { params: { rate_denom: 4 } })];

        expect(rebaseProcessors({ base, pending, hydrated })).toEqual([arp('p2', { params: { rate_denom: 4 } })]);
    });

    it('lets peer deletion win over local edit when pending also added or reordered another processor', () => {
        const base = [arp('p1', { params: { rate_denom: 8 } }), arp('p2', { params: { rate_denom: 4 } })];
        const pending = [
            arp('p2', { params: { rate_denom: 4 } }),
            arp('p1', { params: { rate_denom: 14 } }),
            arp('p3', { params: { rate_denom: 16 } }),
        ];
        const hydrated = [arp('p2', { params: { rate_denom: 4 } })];

        expect(rebaseProcessors({ base, pending, hydrated })).toEqual([
            arp('p2', { params: { rate_denom: 4 } }),
            arp('p3', { params: { rate_denom: 16 } }),
        ]);
    });

    it('adds a locally added processor', () => {
        const base = [arp('p1')];
        const pending = [arp('p1'), arp('p2', { params: { rate_denom: 16 } })];
        const hydrated = [arp('p1'), arp('peer')];

        expect(rebaseProcessors({ base, pending, hydrated })).toEqual([
            arp('p1'),
            arp('p2', { params: { rate_denom: 16 } }),
            arp('peer'),
        ]);
    });

    it('keeps a locally deleted processor deleted even when hydrated edited it', () => {
        const base = [arp('p1'), arp('p2')];
        const pending = [arp('p2')];
        const hydrated = [arp('p1', { params: { rate_denom: 32, gate: 0.2 } }), arp('p2')];

        expect(rebaseProcessors({ base, pending, hydrated })).toEqual([arp('p2')]);
    });

    it('preserves a concurrent peer param edit when pending reorders processors', () => {
        const base = [
            arp('p1', { params: { rate_denom: 8, gate: 0.8 } }),
            arp('p2', { params: { rate_denom: 4, gate: 0.8 } }),
        ];
        const pending = [
            arp('p2', { params: { rate_denom: 4, gate: 0.8 } }),
            arp('p1', { params: { rate_denom: 14, gate: 0.8 } }),
        ];
        const hydrated = [
            arp('p1', { params: { rate_denom: 8, gate: 0.5, peer_param: 9 } }),
            arp('p2', { params: { rate_denom: 4, gate: 0.8 } }),
        ];

        expect(rebaseProcessors({ base, pending, hydrated })).toEqual([
            arp('p2', { params: { rate_denom: 4, gate: 0.8 } }),
            arp('p1', { params: { rate_denom: 14, gate: 0.5, peer_param: 9 } }),
        ]);
    });

    it('omits params on a paramless processor field edit when neither side has durable params', () => {
        const base = [groove('g1', { name: 'Old' })];
        const pending = [groove('g1', { name: 'New' })];
        const hydrated = [groove('g1', { name: 'Old', bypassed: true })];

        const rebased = rebaseProcessors({ base, pending, hydrated });

        expect(rebased).toEqual([{ id: 'g1', type: 'groove', name: 'New', bypassed: true }]);
        expect(Object.hasOwn(rebased[0]!, 'params')).toBe(false);
    });

    it('strips transient chordMemory learn and clear params during rebase', () => {
        const base: YeastProcessorInfo[] = [
            { id: 'cm1', type: 'chordMemory', name: 'CM', bypassed: false, params: { bank: 1 } },
        ];
        const pending: YeastProcessorInfo[] = [
            {
                id: 'cm1',
                type: 'chordMemory',
                name: 'CM',
                bypassed: false,
                params: { bank: 2, learn: 1, clear: 1 },
            },
        ];
        const hydrated: YeastProcessorInfo[] = [
            {
                id: 'cm1',
                type: 'chordMemory',
                name: 'CM',
                bypassed: false,
                params: { bank: 1, voices: 4, learn: 1 },
            },
        ];

        expect(rebaseProcessors({ base, pending, hydrated })).toEqual([
            { id: 'cm1', type: 'chordMemory', name: 'CM', bypassed: false, params: { bank: 2, voices: 4 } },
        ]);
    });
});

describe('rebasePendingYeastState', () => {
    it('returns null when pendingValue is null', () => {
        const hydratedValue: YeastState = { processors: [arp('p1')], uiLevel: 1 };
        expect(rebasePendingYeastState({ baseValue: null, pendingValue: null, hydratedValue })).toBeNull();
    });

    it('preserves a second peer param edit across a sequential double-rebase', () => {
        const base1: YeastState = { processors: [arp('p1', { params: { rate_denom: 8, gate: 0.8 } })], uiLevel: 1 };
        const pending: YeastState = { processors: [arp('p1', { params: { rate_denom: 14, gate: 0.8 } })], uiLevel: 1 };
        const hydrated1: YeastState = {
            processors: [arp('p1', { params: { rate_denom: 8, gate: 0.6 } })],
            uiLevel: 1,
        };

        const rebased1 = rebasePendingYeastState({ baseValue: base1, pendingValue: pending, hydratedValue: hydrated1 });
        expect(rebased1?.processors).toEqual([arp('p1', { params: { rate_denom: 14, gate: 0.6 } })]);

        const hydrated2: YeastState = {
            processors: [arp('p1', { params: { rate_denom: 8, gate: 0.6, peer_param: 99 } })],
            uiLevel: 1,
        };

        const rebased2 = rebasePendingYeastState({
            baseValue: hydrated1,
            pendingValue: rebased1,
            hydratedValue: hydrated2,
        });
        expect(rebased2?.processors).toEqual([arp('p1', { params: { rate_denom: 14, gate: 0.6, peer_param: 99 } })]);
    });
});
