import { describe, it, expect, beforeEach } from 'vitest';

import {
    defaultVcaGroupState,
    vcaGroupStore,
    sanitizeVcaGroups,
    type VcaGroup,
} from '../vcaGroupStore';

const make_group = (id: string): VcaGroup => ({
    id,
    name: `VCA ${id}`,
    gain: 0.8,
    muted: false,
    trackIds: ['t1', 't2'],
});

describe('vcaGroupStore', () => {
    beforeEach(() => {
        vcaGroupStore.set(defaultVcaGroupState);
    });

    it('defaults to empty groups', () => {
        expect(vcaGroupStore.value?.groups).toEqual([]);
    });

    it('stores groups when projected for one-time legacy migration', () => {
        const groups = [make_group('g1'), make_group('g2')];
        vcaGroupStore.set({ groups });
        expect(vcaGroupStore.value?.groups).toEqual(groups);
        expect(vcaGroupStore.value?.groups).toHaveLength(2);
    });

    it('subscribe fires on set', () => {
        let called = false;
        const unsub = vcaGroupStore.subscribe(() => {
            called = true;
        });
        vcaGroupStore.set({ groups: [make_group('g1')] });
        expect(called).toBe(true);
        unsub();
    });

    describe('sanitizeVcaGroups', () => {
        it('keeps a well-formed persisted group and copies its trackIds', () => {
            const persisted = [{ id: 'g1', name: 'Drums', gain: 0.5, muted: true, trackIds: ['t1'] }];

            const decoded = sanitizeVcaGroups(persisted);

            expect(decoded).toEqual([{ id: 'g1', name: 'Drums', gain: 0.5, muted: true, trackIds: ['t1'] }]);
            expect(decoded[0]?.trackIds).not.toBe(persisted[0]?.trackIds);
        });

        it('drops rows that could not drive a gain and keeps the ones that can', () => {
            const decoded = sanitizeVcaGroups([
                { id: 'g-nan', name: 'Bad', gain: Number.NaN, muted: false, trackIds: [] },
                { id: '', name: 'No id', gain: 1, muted: false, trackIds: [] },
                { id: 'g-ok', name: 'Good', gain: 0.25, muted: false, trackIds: ['t1'] },
                { id: 'g-ok', name: 'Duplicate', gain: 2, muted: true, trackIds: ['t2'] },
            ]);

            expect(decoded.map((group) => group.id)).toEqual(['g-ok']);
            expect(decoded[0]?.gain).toBe(0.25);
        });

        it('decodes a non-array to no groups', () => {
            expect(sanitizeVcaGroups(undefined)).toEqual([]);
            expect(sanitizeVcaGroups({ groups: [] })).toEqual([]);
        });
    });
});
