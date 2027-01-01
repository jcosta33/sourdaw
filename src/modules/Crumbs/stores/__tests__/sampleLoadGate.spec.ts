import { describe, expect, it } from 'vitest';

import {
    beginCrumbsPairedReconcile,
    retireCrumbsPairedReconciles,
    hasUnsettledCrumbsPairedReconcile,
} from '../sampleLoadGate';

/**
 * The paired-reconcile hold's contract, pinned directly: concurrent paired
 * reconciles for one device nest, and the mirror releases only when the LAST
 * of them settles — the first settle of a collapsed pair must not expose the
 * second's mid-pair state to the persistence mirror.
 */
describe('sampleLoadGate paired-reconcile hold', () => {
    it('holds between a begin and its end', () => {
        const release = beginCrumbsPairedReconcile('gate-dev-1');
        expect(hasUnsettledCrumbsPairedReconcile('gate-dev-1')).toBe(true);

        release();
        expect(hasUnsettledCrumbsPairedReconcile('gate-dev-1')).toBe(false);
    });

    it('keeps the hold while a concurrent paired reconcile is still unsettled', () => {
        const first = beginCrumbsPairedReconcile('gate-dev-2');
        const second = beginCrumbsPairedReconcile('gate-dev-2');

        first();
        expect(hasUnsettledCrumbsPairedReconcile('gate-dev-2')).toBe(true);

        second();
        expect(hasUnsettledCrumbsPairedReconcile('gate-dev-2')).toBe(false);
    });

    it('tracks devices independently', () => {
        const release = beginCrumbsPairedReconcile('gate-dev-3');
        beginCrumbsPairedReconcile('gate-dev-4');

        release();
        expect(hasUnsettledCrumbsPairedReconcile('gate-dev-3')).toBe(false);
        expect(hasUnsettledCrumbsPairedReconcile('gate-dev-4')).toBe(true);
    });
    it('does not release a successor hold when an old project settles', () => {
        const old = beginCrumbsPairedReconcile('retired');
        retireCrumbsPairedReconciles();
        const current = beginCrumbsPairedReconcile('retired');
        expect(old()).toBe(false);
        expect(hasUnsettledCrumbsPairedReconcile('retired')).toBe(true);
        expect(current()).toBe(true);
        expect(hasUnsettledCrumbsPairedReconcile('retired')).toBe(false);
    });
});
