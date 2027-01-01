import { describe, it, expect, vi, beforeEach } from 'vitest';

import { togglePlayback } from '../togglePlayback';

const mocks = vi.hoisted(() => ({
    getTransportState: vi.fn(),
    pausePlayback: vi.fn(),
    startPlayback: vi.fn(),
}));

vi.mock('#/modules/Transport/repositories/transport/getTransportState', () => ({
    getTransportState: mocks.getTransportState,
}));

vi.mock('../pausePlayback', () => ({ pausePlayback: mocks.pausePlayback }));
vi.mock('../startPlayback', () => ({ startPlayback: mocks.startPlayback }));

describe('togglePlayback', () => {
    beforeEach(() => vi.clearAllMocks());

    it('calls startPlayback if not playing', async () => {
        mocks.getTransportState.mockReturnValue({ isPlaying: false });
        togglePlayback();
        await vi.waitFor(() => {
            expect(mocks.startPlayback).toHaveBeenCalled();
        });
    });

    it('calls pausePlayback if playing', async () => {
        mocks.getTransportState.mockReturnValue({ isPlaying: true });
        togglePlayback();
        await vi.waitFor(() => {
            expect(mocks.pausePlayback).toHaveBeenCalled();
        });
    });

    it('is a no-op when no transport state exists', () => {
        mocks.getTransportState.mockReturnValue(undefined);
        togglePlayback();
        expect(mocks.startPlayback).not.toHaveBeenCalled();
        expect(mocks.pausePlayback).not.toHaveBeenCalled();
    });
});
