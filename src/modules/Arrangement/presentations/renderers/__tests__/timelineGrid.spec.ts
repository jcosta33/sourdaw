import { afterEach, describe, expect, it } from 'vitest';

import { timeSignatureMapStore, transportStore } from '#/modules/Transport/stores';
import { defaultTransportState } from '#/modules/Transport/useCases';

import { getTimelineGridLines } from '../timelineGrid';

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

describe('getTimelineGridLines', () => {
    it('marks bar lines strong and beat lines quiet, following a meter change', () => {
        useMeter([{ id: 'waltz', beat: 8, numerator: 3, denominator: 4 }]);

        const lines = getTimelineGridLines(0, 14, 20);

        expect(lines.map((line) => line.beat)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
        expect(strongBeats(lines)).toEqual([0, 4, 8, 11, 14]);
    });

    it('drops beat lines and marks every fourth bar once a bar is under 40 px', () => {
        useMeter([]);

        // A 4/4 bar at 9 px per beat is 36 px.
        const lines = getTimelineGridLines(0, 32, 9);

        expect(lines.map((line) => line.beat)).toEqual([0, 4, 8, 12, 16, 20, 24, 28, 32]);
        expect(strongBeats(lines)).toEqual([0, 16, 32]);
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
