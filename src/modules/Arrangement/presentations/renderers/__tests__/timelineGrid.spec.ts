import { afterEach, describe, expect, it, vi } from 'vitest';

import { timeSignatureMapStore, transportStore } from '#/modules/Transport/stores';
import { defaultTransportState, getTimelineRulerGrid } from '#/modules/Transport/useCases';

import { getBarStep, getTimelineGridLines, isStrongBarLine } from '../timelineGrid';

vi.mock('#/modules/Transport/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Transport/useCases')>();
    return { ...actual, getTimelineRulerGrid: vi.fn(actual.getTimelineRulerGrid) };
});

const previousTransport = transportStore.value;
const previousMeterMap = timeSignatureMapStore.value;

function useMeter(changes: { id: string; beat: number; numerator: number; denominator: number }[]): void {
    transportStore.set({ ...defaultTransportState, timeSignatureNumerator: 4, timeSignatureDenominator: 4 });
    timeSignatureMapStore.set({ changes });
}

afterEach(() => {
    transportStore.set(previousTransport!);
    timeSignatureMapStore.set(previousMeterMap!);
});

const strongBeats = (lines: ReturnType<typeof getTimelineGridLines>) =>
    lines.filter((line) => line.strong).map((line) => line.beat);

describe('getBarStep', () => {
    it.each([
        [224, 1],
        [56, 1],
        [55.9, 2],
        [28, 2],
        [27.9, 4],
        [14, 4],
        [13.9, 8],
        [7, 8],
        [3.5, 16],
        [1, 64],
    ])('gives bars %s px wide a step of %s', (barPixels, step) => {
        expect(getBarStep(barPixels)).toBe(step);
    });

    it('decides which bar lines are strong', () => {
        expect([0, 1, 2, 3, 4].map((bar) => isStrongBarLine(bar, 20))).toEqual([true, false, false, false, true]);
    });
});

describe('getTimelineGridLines', () => {
    it('marks bar lines strong and beat lines quiet, following a meter change', () => {
        useMeter([{ id: 'waltz', beat: 8, numerator: 3, denominator: 4 }]);

        const lines = getTimelineGridLines(0, 14, 20);

        expect(lines.map((line) => line.beat)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
        expect(strongBeats(lines)).toEqual([0, 4, 8, 11, 14]);
    });

    it('drops beat lines under 40 px a bar and keeps the bars between the step quiet', () => {
        useMeter([]);

        // A 4/4 bar at 9 px per beat is 36 px, so the step is 2 bars.
        const lines = getTimelineGridLines(0, 32, 9);

        expect(lines.map((line) => line.beat)).toEqual([0, 4, 8, 12, 16, 20, 24, 28, 32]);
        expect(strongBeats(lines)).toEqual([0, 8, 16, 24, 32]);
    });

    it('keeps beat lines on 40 to 55 px bars and marks every second bar line', () => {
        useMeter([]);

        // A 4/4 bar at 12 px per beat is 48 px.
        const lines = getTimelineGridLines(0, 16, 12);

        expect(lines).toHaveLength(17);
        expect(strongBeats(lines)).toEqual([0, 8, 16]);
    });

    it('enumerates no beat while scrolling a view too narrow to draw any', () => {
        useMeter([]);
        vi.mocked(getTimelineRulerGrid).mockClear();

        getTimelineGridLines(1, 33, 9);
        getTimelineGridLines(2, 34, 9);

        const bars = vi.mocked(getTimelineRulerGrid).mock.results.flatMap((result) => result.value);
        expect(vi.mocked(getTimelineRulerGrid)).toHaveBeenCalledTimes(2);
        expect(bars.flatMap((bar) => bar.ticks)).toEqual([]);
    });

    it('counts the step from bar 1, not from the first bar in view', () => {
        useMeter([]);

        expect(strongBeats(getTimelineGridLines(4, 24, 9))).toEqual([8, 16, 24]);
    });

    it('returns the same lines for the same view and recomputes after a scroll', () => {
        useMeter([]);

        const first = getTimelineGridLines(0, 16, 20);

        expect(getTimelineGridLines(0, 16, 20)).toBe(first);
        expect(getTimelineGridLines(1, 17, 20)).not.toBe(first);
    });

    it('gives new lines for the same range after the meter map or the project meter changes', () => {
        useMeter([]);
        expect(strongBeats(getTimelineGridLines(0, 12, 20))).toEqual([0, 4, 8, 12]);

        timeSignatureMapStore.set({ changes: [{ id: 'waltz', beat: 0, numerator: 3, denominator: 4 }] });
        expect(strongBeats(getTimelineGridLines(0, 12, 20))).toEqual([0, 3, 6, 9, 12]);

        useMeter([]);
        const changes = timeSignatureMapStore.value!.changes;
        getTimelineGridLines(0, 12, 20);
        transportStore.set({ ...defaultTransportState, timeSignatureNumerator: 6, timeSignatureDenominator: 4 });

        expect(timeSignatureMapStore.value!.changes).toBe(changes);
        expect(strongBeats(getTimelineGridLines(0, 12, 20))).toEqual([0, 6, 12]);
    });

    it('gives new lines for the same range at another zoom', () => {
        useMeter([]);
        expect(getTimelineGridLines(0, 16, 20)).toHaveLength(17);

        expect(getTimelineGridLines(0, 16, 9).map((line) => line.beat)).toEqual([0, 4, 8, 12, 16]);
    });
});
