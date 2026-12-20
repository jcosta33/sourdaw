import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TrackDummy } from '../../../../__tests__/TrackDummy';
import { ensureSendTargetLiveStrip } from '../ensureSendTargetLiveStrip';

const mocks = vi.hoisted(() => ({
    getTrackStrip: vi.fn<(trackId: string) => { trackId: string } | undefined>(),
    getAllTracks: vi.fn(),
    projectTrackToLiveStrip: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        getTrackStrip: mocks.getTrackStrip,
    };
});

vi.mock('../../../../repositories/track/getAllTracks', () => ({
    getAllTracks: mocks.getAllTracks,
}));

vi.mock('../../../projectTrackToLiveStrip', () => ({
    projectTrackToLiveStrip: mocks.projectTrackToLiveStrip,
}));

describe('ensureSendTargetLiveStrip', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getTrackStrip.mockReturnValue(undefined);
        mocks.getAllTracks.mockReturnValue([]);
    });

    it('skips projection when sourceTrackId has no live strip or busId already has a live strip', () => {
        const bus = TrackDummy.create({ id: 'bus-1', kind: 'bus', outputId: 'master' });
        mocks.getAllTracks.mockReturnValue([bus]);

        ensureSendTargetLiveStrip('source-1', 'bus-1');
        expect(mocks.projectTrackToLiveStrip).not.toHaveBeenCalled();

        mocks.getTrackStrip.mockImplementation((trackId) => ({ trackId }));
        ensureSendTargetLiveStrip('source-1', 'bus-1');
        expect(mocks.projectTrackToLiveStrip).not.toHaveBeenCalled();
    });

    it('projects busId and uninitialized upstream output targets in destination-first order', () => {
        const master = TrackDummy.create({ id: 'master', kind: 'master', outputId: 'hw_out' });
        const outerBus = TrackDummy.create({ id: 'bus-outer', kind: 'bus', outputId: 'master' });
        const innerBus = TrackDummy.create({ id: 'bus-inner', kind: 'bus', outputId: 'bus-outer' });
        const hwBus = TrackDummy.create({ id: 'bus-hw', kind: 'bus', outputId: 'hw_out' });

        mocks.getAllTracks.mockReturnValue([master, outerBus, innerBus, hwBus]);
        mocks.getTrackStrip.mockImplementation((trackId) =>
            trackId === 'source-1' || trackId === 'master' ? { trackId } : undefined
        );

        ensureSendTargetLiveStrip('source-1', 'bus-inner');

        expect(mocks.projectTrackToLiveStrip).toHaveBeenNthCalledWith(1, {
            trackId: 'bus-outer',
            deferSidechainWiring: true,
            activateDormantExternalPlugins: true,
        });
        expect(mocks.projectTrackToLiveStrip).toHaveBeenNthCalledWith(2, {
            trackId: 'bus-inner',
            deferSidechainWiring: false,
            activateDormantExternalPlugins: true,
        });
        expect(mocks.projectTrackToLiveStrip).toHaveBeenCalledTimes(2);

        vi.clearAllMocks();
        ensureSendTargetLiveStrip('source-1', 'bus-hw');

        expect(mocks.projectTrackToLiveStrip).toHaveBeenCalledExactlyOnceWith({
            trackId: 'bus-hw',
            deferSidechainWiring: false,
            activateDormantExternalPlugins: true,
        });
    });

    it('ignores duplicate track IDs and stops on output cycles', () => {
        const dupA = TrackDummy.create({ id: 'bus-dup', kind: 'bus', outputId: 'hw_out' });
        const dupB = TrackDummy.create({ id: 'bus-dup', kind: 'bus', outputId: 'hw_out' });
        const cycleA = TrackDummy.create({ id: 'bus-a', kind: 'bus', outputId: 'bus-b' });
        const cycleB = TrackDummy.create({ id: 'bus-b', kind: 'bus', outputId: 'bus-a' });

        mocks.getAllTracks.mockReturnValue([dupA, dupB, cycleA, cycleB]);
        mocks.getTrackStrip.mockImplementation((trackId) => (trackId === 'source-1' ? { trackId } : undefined));

        ensureSendTargetLiveStrip('source-1', 'bus-dup');
        expect(mocks.projectTrackToLiveStrip).not.toHaveBeenCalled();

        ensureSendTargetLiveStrip('source-1', 'bus-a');
        expect(mocks.projectTrackToLiveStrip).toHaveBeenNthCalledWith(1, {
            trackId: 'bus-b',
            deferSidechainWiring: true,
            activateDormantExternalPlugins: true,
        });
        expect(mocks.projectTrackToLiveStrip).toHaveBeenNthCalledWith(2, {
            trackId: 'bus-a',
            deferSidechainWiring: false,
            activateDormantExternalPlugins: true,
        });
        expect(mocks.projectTrackToLiveStrip).toHaveBeenCalledTimes(2);
    });
});
