import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({ order: [] as string[] }));
const repository_set = vi.hoisted(() => vi.fn());
const release_on_sink_move = vi.hoisted(() => vi.fn());

vi.mock('../../../repositories/webMidi/lifecycle/setMidiInputTrack', () => ({
    setMidiInputTrack: repository_set,
}));

vi.mock('../releaseHoldsOnHostedSinkMove', () => ({
    releaseHoldsOnHostedSinkMove: release_on_sink_move,
}));

import { setMidiInputTrack } from '../setMidiInputTrack';

describe('setMidiInputTrack', () => {
    beforeEach(() => {
        calls.order.length = 0;
        repository_set.mockReset();
        release_on_sink_move.mockReset();
        repository_set.mockImplementation(() => calls.order.push('repository'));
        release_on_sink_move.mockImplementation(() => calls.order.push('release-check'));
    });

    it('points the live input at the track, then checks whether that moved the hosted sink', () => {
        setMidiInputTrack('track-2', 'arm-track-2');

        expect(repository_set.mock.calls).toEqual([['track-2', 'arm-track-2']]);
        expect(calls.order).toEqual(['repository', 'release-check']);
    });

    it('checks the sink after the input is cleared too', () => {
        setMidiInputTrack(null);

        expect(repository_set.mock.calls).toEqual([[null]]);
        expect(release_on_sink_move).toHaveBeenCalledTimes(1);
    });
});
