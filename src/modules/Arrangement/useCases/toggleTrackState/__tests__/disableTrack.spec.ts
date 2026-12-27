import { describe, it, expect, vi, beforeEach } from 'vitest';

import { disableTrack } from '../disableTrack';

const mocks = vi.hoisted(() => ({
    updateTrack: vi.fn(),
    getTrackById: vi.fn(),
    getTrackStoreState: vi.fn(),
    applySoloLogic: vi.fn(),
    engineSetTrackMute: vi.fn(),
}));

vi.mock('#/modules/Arrangement/repositories/track/updateTrack', () => ({
    updateTrack: mocks.updateTrack,
}));

vi.mock('#/modules/Arrangement/repositories/track/getTrackById', () => ({
    getTrackById: mocks.getTrackById,
}));

vi.mock('../../getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

vi.mock('../applySoloLogic', () => ({
    applySoloLogic: mocks.applySoloLogic,
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    setTrackMute: mocks.engineSetTrackMute,
}));

describe('disableTrack', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getTrackStoreState.mockReturnValue(null);
    });

    it('reconciles solo logic when track store state is active', () => {
        mocks.getTrackById.mockReturnValue({ id: 't1', muted: false });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [], selectedTrackId: null });

        disableTrack('t1', true);

        expect(mocks.updateTrack).toHaveBeenCalledWith('t1', expect.any(Function));
        expect(mocks.applySoloLogic).toHaveBeenCalledTimes(1);
        expect(mocks.engineSetTrackMute).not.toHaveBeenCalled();
    });

    it('disables track and mutes it in engine when track store state is unavailable', () => {
        mocks.getTrackById.mockReturnValue({ id: 't1', muted: false });

        disableTrack('t1', true);

        expect(mocks.updateTrack).toHaveBeenCalledWith('t1', expect.any(Function));
        expect(mocks.engineSetTrackMute).toHaveBeenCalledWith('t1', true);
    });

    it('enables track and restores previous mute state in engine', () => {
        mocks.getTrackById.mockReturnValue({ id: 't1', muted: true });

        disableTrack('t1', false);

        expect(mocks.engineSetTrackMute).toHaveBeenCalledWith('t1', true);

        mocks.getTrackById.mockReturnValue({ id: 't1', muted: false });
        disableTrack('t1', false);
        expect(mocks.engineSetTrackMute).toHaveBeenLastCalledWith('t1', false);
    });

    it('defaults to unmuted when re-enabling an unknown track', () => {
        // getTrackById returns undefined -> track?.muted is undefined -> ?? false.
        mocks.getTrackById.mockReturnValue(undefined);

        disableTrack('t1', false);

        expect(mocks.engineSetTrackMute).toHaveBeenLastCalledWith('t1', false);
    });
});
