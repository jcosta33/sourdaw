import { describe, expect, it } from 'vitest';

import { isTrackMixerAutomationLane } from '../readTrackMixerAutomationLanes';

describe('isTrackMixerAutomationLane', () => {
    it.each([
        ['track-level gain', { trackId: 't1', parameterId: 'gain' }, true],
        ['track-level pan', { trackId: 't1', parameterId: 'pan' }, true],
        ['device parameter', { trackId: 't1', parameterId: 'drive' }, false],
        ['clip-scoped gain', { trackId: 't1', clipId: 'c1', parameterId: 'gain' }, false],
        ['foreign track gain', { trackId: 't2', parameterId: 'gain' }, false],
    ] as const)('%s -> %s', (_label, lane, expected) => {
        expect(isTrackMixerAutomationLane(lane, 't1')).toBe(expected);
    });
});
