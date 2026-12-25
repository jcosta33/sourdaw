import { describe, expect, it } from 'vitest';

import { getBusyTrackSteps } from '../timelineOverviewShape';

const track = (...spans: [number, number][]) => ({
    clips: spans.map(([startBeat, endBeat]) => ({ startBeat, endBeat })),
});

describe('getBusyTrackSteps', () => {
    it('counts the tracks holding a clip, not the clips', () => {
        const steps = getBusyTrackSteps([
            track([0, 8], [4, 12]),
            track([4, 16]),
            // An empty clip holds nothing.
            track([20, 20]),
        ]);

        expect(steps).toEqual([
            { beat: 0, count: 1 },
            { beat: 4, count: 2 },
            { beat: 8, count: 2 },
            { beat: 12, count: 1 },
            { beat: 16, count: 0 },
        ]);
    });

    it('takes every clip edge on one beat before counting', () => {
        const steps = getBusyTrackSteps([track([0, 8]), track([8, 16])]);

        expect(steps).toEqual([
            { beat: 0, count: 1 },
            { beat: 8, count: 1 },
            { beat: 16, count: 0 },
        ]);
    });

    it('has no steps for a song without clips', () => {
        expect(getBusyTrackSteps([track()])).toEqual([]);
    });
});
