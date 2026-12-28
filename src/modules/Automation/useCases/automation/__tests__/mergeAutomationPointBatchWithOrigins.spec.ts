import { describe, expect, it } from 'vitest';

import { type AutomationPoint } from '../../../models/Automation';
import { mergeAutomationPointBatchWithOrigins } from '../mergeAutomationPointBatchWithOrigins';

function point(beat: number, value: number, id?: string): AutomationPoint {
    return { beat, id, value, curve: 'linear', tension: 0 };
}

describe('mergeAutomationPointBatchWithOrigins', () => {
    it('reports the existing slot each incoming sample actually claimed', () => {
        const existing = [point(0, 0.2, 'base'), point(8, 0.5, 'base-a'), point(8, 0.9, 'base-b'), point(12, 0.1)];
        const seen: Array<number | undefined> = [];
        const merged = mergeAutomationPointBatchWithOrigins(existing, [0, 1, 2, 3], [point(7.99, 0.8)], {
            mergeEpsilon: 0.05,
            incomingOrigin: (claimedOrigin) => {
                seen.push(claimedOrigin);
                return claimedOrigin ?? 99;
            },
        });

        expect(seen).toEqual([1]);
        expect(merged?.incomingTargets).toEqual([1]);
        expect(merged?.points.map((candidate) => candidate.beat)).toEqual([0, 7.99, 8, 12]);
        expect(merged?.points[2]?.id).toBe('base-b');
        expect(merged?.origins).toEqual([0, 1, 2, 3]);
    });

    it('gives an incoming-only point no claimed origin', () => {
        const seen: Array<number | undefined> = [];
        const merged = mergeAutomationPointBatchWithOrigins(
            [point(0, 0.2, 'base'), point(8, 0.8, 'tail')],
            [0, 1],
            [point(4, 0.5)],
            {
                mergeEpsilon: 0.05,
                incomingOrigin: (claimedOrigin) => {
                    seen.push(claimedOrigin);
                    return claimedOrigin ?? 99;
                },
            }
        );

        expect(seen).toEqual([undefined]);
        expect(merged?.incomingTargets).toEqual([null]);
        expect(merged?.points.map((candidate) => candidate.beat)).toEqual([0, 4, 8]);
        expect(merged?.origins).toEqual([0, 99, 1]);
    });

    it('carries the first claimed origin through an incoming collision chain', () => {
        const seen: Array<number | undefined> = [];
        const merged = mergeAutomationPointBatchWithOrigins(
            [point(0, 0.2, 'base'), point(8, 0.8, 'tail')],
            [0, 1],
            [point(7.99, 0.6), point(8.01, 0.7)],
            {
                mergeEpsilon: 0.05,
                incomingOrigin: (claimedOrigin) => {
                    seen.push(claimedOrigin);
                    return claimedOrigin ?? 99;
                },
            }
        );

        expect(seen).toEqual([1, 1]);
        expect(merged?.incomingTargets).toEqual([1, 1]);
        expect(merged?.points.map((candidate) => candidate.beat)).toEqual([0, 8.01]);
        expect(merged?.origins).toEqual([0, 1]);
    });

    it('leaves a protected peer point in place and reports no target for the displaced sample', () => {
        const existing = [point(0, 0.2, 'base'), point(0.5, 0.95, 'base-a'), point(1, 0.3, 'next')];
        const merged = mergeAutomationPointBatchWithOrigins(existing, [0, 1, 2], [point(0.5, 0.8)], {
            mergeEpsilon: 0.05,
            protectedIndices: new Set([1]),
            incomingOrigin: (claimedOrigin) => claimedOrigin ?? 99,
        });

        expect(merged?.incomingTargets).toEqual([null]);
        expect(merged?.points.map((candidate) => candidate.beat)).toEqual([0, 0.5, 0.5, 1]);
        expect(merged?.points.slice(1, 3).map((candidate) => candidate.id)).toEqual(['base-a', undefined]);
        expect(merged?.origins).toEqual([0, 1, 99, 2]);
    });
});
