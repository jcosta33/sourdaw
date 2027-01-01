import { describe, expect, it } from 'vitest';

import { type AutomationWritePassComp } from '../../../models/Automation';
import { mapAutomationWritePassCompTime } from '../mapAutomationWritePassCompTime';

function source(): AutomationWritePassComp {
    const points = [2, 4, 8].map((beat) => ({
        id: `auto-point-pass-${beat}`,
        beat,
        value: beat / 10,
        curve: 'linear' as const,
        tension: 0,
    }));
    return {
        editId: 'pass',
        editPoints: points,
        passes: [{ id: 'pass', kind: 'recorded', startBeat: 2, endBeat: 8, points }],
        selection: [{ passId: 'pass', startBeat: 2, endBeat: 8 }],
    };
}

describe('recorded automation placement during project time edits', () => {
    it('keeps a half-open closing extent at insertion while moving the source boundary and later evidence', () => {
        const shifted = mapAutomationWritePassCompTime(source(), { type: 'insert', atBeat: 8, durationBeats: 4 });
        expect(shifted?.passes[0]).toMatchObject({ id: 'pass', startBeat: 2, endBeat: 8 });
        expect(shifted?.selection).toEqual([{ passId: 'pass', startBeat: 2, endBeat: 8 }]);
        expect(shifted?.passes[0]?.points.map((point) => point.beat)).toEqual([2, 4, 12]);
        expect(shifted?.editPoints.map((point) => point.beat)).toEqual([2, 4, 12]);
    });

    it('moves a retained source and its selected interval together', () => {
        const shifted = mapAutomationWritePassCompTime(source(), { type: 'insert', atBeat: 2, durationBeats: 3 });
        expect(shifted?.passes[0]).toMatchObject({ id: 'pass', startBeat: 5, endBeat: 11 });
        expect(shifted?.passes[0]?.points.map((point) => point.beat)).toEqual([5, 7, 11]);
        expect(shifted?.selection).toEqual([{ passId: 'pass', startBeat: 5, endBeat: 11 }]);
    });

    it('removes deleted source samples and evidence without moving them to a fabricated survivor', () => {
        const deleted = mapAutomationWritePassCompTime(source(), { type: 'delete', startBeat: 2, endBeat: 6 });
        expect(deleted?.passes[0]).toMatchObject({ id: 'pass', startBeat: 2, endBeat: 4 });
        expect(deleted?.passes[0]?.points.map((point) => point.beat)).toEqual([4]);
        expect(deleted?.editPoints.map((point) => point.beat)).toEqual([4]);
        expect(deleted?.selection).toEqual([{ passId: 'pass', startBeat: 2, endBeat: 4 }]);
    });

    it('removes a completely deleted take while leaving the input available to the exact inverse', () => {
        const before = source();
        const snapshot = structuredClone(before);
        const deleted = mapAutomationWritePassCompTime(before, { type: 'delete', startBeat: 0, endBeat: 10 });
        expect(deleted?.passes).toEqual([]);
        expect(deleted?.selection).toEqual([]);
        expect(deleted?.editPoints).toEqual([]);
        expect(before).toEqual(snapshot);
    });

    it('refuses a finite insertion whose resulting source or extent would overflow', () => {
        const before = source();
        before.passes[0]!.endBeat = Number.MAX_VALUE;
        before.passes[0]!.points[2]!.beat = Number.MAX_VALUE;
        before.editPoints = [];
        expect(
            mapAutomationWritePassCompTime(before, { type: 'insert', atBeat: 0, durationBeats: Number.MAX_VALUE })
        ).toBeNull();
    });
});
