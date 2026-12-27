import { describe, it, expect, vi, beforeEach } from 'vitest';

import { setSend } from '../setSend';

const mocks = vi.hoisted(() => ({
    getTrackById: vi.fn(),
    getAllTracks: vi.fn(),
    updateTrack: vi.fn(),
    engineSetSend: vi.fn(),
    engineRemoveSend: vi.fn(),
    ensureSendTargetLiveStrip: vi.fn(),
    applySoloLogic: vi.fn(),
    getTrackStrip: vi.fn<(trackId: string) => { trackId: string } | undefined>(),
    getAllSidechainRoutes: vi.fn(),
}));

vi.mock('../../../../repositories/track/getTrackById', () => ({
    getTrackById: mocks.getTrackById,
}));

vi.mock('../../../../repositories/track/getAllTracks', () => ({
    getAllTracks: mocks.getAllTracks,
}));

vi.mock('../../../../repositories/track/updateTrack', () => ({
    updateTrack: mocks.updateTrack,
}));

vi.mock('../ensureSendTargetLiveStrip', () => ({
    ensureSendTargetLiveStrip: mocks.ensureSendTargetLiveStrip,
}));

vi.mock('../../../toggleTrackState/applySoloLogic', () => ({
    applySoloLogic: mocks.applySoloLogic,
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getTrackStrip: mocks.getTrackStrip,
}));

vi.mock('#/modules/Routing/useCases', async (importOriginal) => ({
    ...(await importOriginal<any>()),
    setSend: mocks.engineSetSend,
    removeSend: mocks.engineRemoveSend,
    getAllSidechainRoutes: mocks.getAllSidechainRoutes,
}));

describe('setSend', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getAllTracks.mockReturnValue([]);
        mocks.getAllSidechainRoutes.mockReturnValue([]);
        mocks.getTrackStrip.mockReturnValue({ trackId: 'bus1' });
    });

    it('adds a new send and notifies engine', () => {
        mocks.getTrackById.mockReturnValue({ id: 't1', kind: 'audio', sends: [] });

        const didWrite = setSend('t1', 'bus1', 0.5, true);

        expect(mocks.updateTrack).toHaveBeenCalledWith('t1', expect.any(Function));
        const updateCall = mocks.updateTrack.mock.calls[0];
        if (!updateCall) {
            throw new Error('expected updateTrack to have been called');
        }
        const updater = updateCall[1];
        expect(updater({ sends: [] })).toEqual({ sends: [{ busId: 'bus1', level: 0.5, preFader: true }] });

        expect(mocks.engineSetSend).toHaveBeenCalledWith('t1', 'bus1', 0.5, true);
        expect(mocks.applySoloLogic).toHaveBeenCalledTimes(1);
        expect(didWrite).toBe(true);
    });

    it('defers the live engine send until the project transaction commits', () => {
        const source: {
            id: string;
            kind: 'audio';
            sends: Array<{ busId: string; level: number; preFader: boolean }>;
        } = { id: 't1', kind: 'audio', sends: [] };
        const target = { id: 'bus1', kind: 'bus', sends: [] };
        mocks.getTrackById.mockImplementation((trackId: string) => {
            if (trackId === source.id) {
                return source;
            }
            return target;
        });

        const runtimeEffect = setSend('t1', 'bus1', 0.5, false, { deferRuntimeEffect: true });

        expect(mocks.updateTrack).toHaveBeenCalledWith('t1', expect.any(Function));
        expect(mocks.ensureSendTargetLiveStrip).not.toHaveBeenCalled();
        expect(mocks.engineSetSend).not.toHaveBeenCalled();
        if (!runtimeEffect) {
            throw new Error('expected a deferred runtime effect');
        }
        runtimeEffect.afterCommit();
        runtimeEffect.afterCommit();
        expect(mocks.ensureSendTargetLiveStrip).toHaveBeenCalledOnce();
        expect(mocks.ensureSendTargetLiveStrip).toHaveBeenCalledWith('t1', 'bus1');
        expect(mocks.engineSetSend).toHaveBeenCalledOnce();
        expect(mocks.engineSetSend).toHaveBeenCalledWith('t1', 'bus1', 0.5, false);
        expect(mocks.ensureSendTargetLiveStrip.mock.invocationCallOrder[0]).toBeLessThan(
            mocks.engineSetSend.mock.invocationCallOrder[0]!
        );
        expect(mocks.applySoloLogic).toHaveBeenCalledTimes(1);

        source.sends = [{ busId: 'bus1', level: 0.7, preFader: true }];
        runtimeEffect.afterAmbiguousCommit();
        expect(mocks.ensureSendTargetLiveStrip).toHaveBeenCalledTimes(2);
        expect(mocks.ensureSendTargetLiveStrip).toHaveBeenLastCalledWith('t1', 'bus1');
        expect(mocks.engineSetSend).toHaveBeenLastCalledWith('t1', 'bus1', 0.7, true);
        expect(mocks.ensureSendTargetLiveStrip.mock.invocationCallOrder[1]).toBeLessThan(
            mocks.engineSetSend.mock.invocationCallOrder[1]!
        );
        expect(mocks.applySoloLogic).toHaveBeenCalledTimes(2);
    });

    it('updates an existing send maintaining preFader state', () => {
        mocks.getTrackById.mockReturnValue({
            id: 't1',
            kind: 'audio',
            sends: [{ busId: 'bus1', level: 0.1, preFader: true }],
        });

        // An omitted tap point keeps the stored one
        setSend('t1', 'bus1', 0.8);

        const updateCall = mocks.updateTrack.mock.calls[0];
        if (!updateCall) {
            throw new Error('expected updateTrack to have been called');
        }
        const updater = updateCall[1];
        expect(updater({ sends: [{ busId: 'bus1', preFader: true }] })).toEqual({
            sends: [{ busId: 'bus1', level: 0.8, preFader: true }],
        });

        expect(mocks.engineSetSend).toHaveBeenCalledWith('t1', 'bus1', 0.8, true);
    });

    it('moves an existing send to the explicitly requested tap point', () => {
        mocks.getTrackById.mockReturnValue({
            id: 't1',
            kind: 'audio',
            sends: [{ busId: 'bus1', level: 0.1, preFader: true }],
        });

        setSend('t1', 'bus1', 0.1, false);

        const updateCall = mocks.updateTrack.mock.calls[0];
        if (!updateCall) {
            throw new Error('expected updateTrack to have been called');
        }
        const updater = updateCall[1];
        expect(updater({ sends: [{ busId: 'bus1', level: 0.1, preFader: true }] })).toEqual({
            sends: [{ busId: 'bus1', level: 0.1, preFader: false }],
        });
        expect(mocks.engineSetSend).toHaveBeenCalledWith('t1', 'bus1', 0.1, false);
    });

    it('rejects dormant VCA send creation before project or engine work', () => {
        mocks.getTrackById.mockReturnValue({ id: 'vca-1', kind: 'vca', sends: [] });

        const didWrite = setSend('vca-1', 'bus1', 0.5);

        expect(mocks.updateTrack).not.toHaveBeenCalled();
        expect(mocks.engineSetSend).not.toHaveBeenCalled();
        expect(didWrite).toBe(false);
    });

    it('rejects a resolved dormant VCA send destination before project or engine work', () => {
        mocks.getTrackById.mockImplementation((trackId: string) => {
            if (trackId === 'audio-1') {
                return { id: 'audio-1', kind: 'audio', sends: [] };
            }
            return { id: 'vca-1', kind: 'vca', sends: [] };
        });

        const didWrite = setSend('audio-1', 'vca-1', 0.5);

        expect(mocks.updateTrack).not.toHaveBeenCalled();
        expect(mocks.engineSetSend).not.toHaveBeenCalled();
        expect(didWrite).toBe(false);
    });

    it('rejects a missing source or destination before project or engine work', () => {
        mocks.getTrackById.mockImplementation((trackId: string) =>
            trackId === 'audio-1' ? { id: 'audio-1', kind: 'audio', sends: [] } : undefined
        );

        const missingDestination = setSend('audio-1', 'missing-bus', 0.5);
        const missingSource = setSend('missing-track', 'audio-1', 0.5);

        expect(missingDestination).toBe(false);
        expect(missingSource).toBe(false);
        expect(mocks.updateTrack).not.toHaveBeenCalled();
        expect(mocks.engineSetSend).not.toHaveBeenCalled();
    });

    // FX-2: a Web Audio cycle with no DelayNode in it is muted by the spec's
    // rendering algorithm, so an unguarded self-send silently kills the track
    // rather than howling. The invariant lives here, at the mutation boundary.
    it('rejects a self-send before project or engine work', () => {
        const track = { id: 't1', kind: 'audio', outputId: 'master', sends: [] };
        mocks.getTrackById.mockReturnValue(track);
        mocks.getAllTracks.mockReturnValue([track]);

        const didWrite = setSend('t1', 't1', 0.5);

        expect(mocks.updateTrack).not.toHaveBeenCalled();
        expect(mocks.engineSetSend).not.toHaveBeenCalled();
        expect(didWrite).toBe(false);
    });

    it('rejects a send that closes an indirect bus A→B→C→A cycle', () => {
        // busA already reaches busC downstream: busA →(send) busB →(output) busC.
        // Sending busC → busA would close the loop.
        const busA = { id: 'busA', kind: 'bus', outputId: 'master', sends: [{ busId: 'busB', level: 1 }] };
        const busB = { id: 'busB', kind: 'bus', outputId: 'busC', sends: [] };
        const busC = { id: 'busC', kind: 'bus', outputId: 'master', sends: [] };
        mocks.getAllTracks.mockReturnValue([busA, busB, busC]);
        mocks.getTrackById.mockImplementation((trackId: string) =>
            [busA, busB, busC].find((track) => track.id === trackId)
        );

        const didWrite = setSend('busC', 'busA', 0.75);

        expect(mocks.updateTrack).not.toHaveBeenCalled();
        expect(mocks.engineSetSend).not.toHaveBeenCalled();
        expect(didWrite).toBe(false);
    });

    it('accepts a send onto a bus that does not route back to the source', () => {
        // Same topology, opposite direction: busA → busC adds a diamond, not a loop.
        const busA = { id: 'busA', kind: 'bus', outputId: 'master', sends: [{ busId: 'busB', level: 1 }] };
        const busB = { id: 'busB', kind: 'bus', outputId: 'busC', sends: [] };
        const busC = { id: 'busC', kind: 'bus', outputId: 'master', sends: [] };
        mocks.getAllTracks.mockReturnValue([busA, busB, busC]);
        mocks.getTrackById.mockImplementation((trackId: string) =>
            [busA, busB, busC].find((track) => track.id === trackId)
        );

        const didWrite = setSend('busA', 'busC', 0.25);

        expect(mocks.engineSetSend).toHaveBeenCalledWith('busA', 'busC', 0.25, false);
        expect(didWrite).toBe(true);
    });

    it('skips engineSetSend on immediate commit when bus strip projection is declined', () => {
        mocks.getTrackById.mockReturnValue({ id: 't1', kind: 'audio', sends: [] });
        mocks.getTrackStrip.mockReturnValue(undefined);

        const didWrite = setSend('t1', 'bus1', 0.5, true);

        expect(didWrite).toBe(true);
        expect(mocks.ensureSendTargetLiveStrip).toHaveBeenCalledExactlyOnceWith('t1', 'bus1');
        expect(mocks.engineSetSend).not.toHaveBeenCalled();
    });

    it('skips engineSetSend on deferred commit and ambiguous commit when bus strip projection is declined', () => {
        const source = {
            id: 't1',
            kind: 'audio',
            sends: [] as Array<{ busId: string; level: number; preFader: boolean }>,
        };
        const target = { id: 'bus1', kind: 'bus', sends: [] };
        mocks.getTrackById.mockImplementation((trackId: string) => (trackId === source.id ? source : target));
        mocks.getTrackStrip.mockReturnValue(undefined);

        const runtimeEffect = setSend('t1', 'bus1', 0.5, false, { deferRuntimeEffect: true });
        if (!runtimeEffect) {
            throw new Error('expected a deferred runtime effect');
        }

        runtimeEffect.afterCommit();
        expect(mocks.ensureSendTargetLiveStrip).toHaveBeenCalledExactlyOnceWith('t1', 'bus1');
        expect(mocks.engineSetSend).not.toHaveBeenCalled();

        source.sends = [{ busId: 'bus1', level: 0.7, preFader: true }];
        runtimeEffect.afterAmbiguousCommit();
        expect(mocks.ensureSendTargetLiveStrip).toHaveBeenCalledTimes(2);
        expect(mocks.engineSetSend).not.toHaveBeenCalled();
    });

    it('rejects a send that closes a cycle through an existing sidechain edge', () => {
        // busA →(sidechain key) busB. A send busB → busA closes the loop even
        // though neither sends nor outputs alone reach back.
        const busA = { id: 'busA', kind: 'bus', outputId: 'master', sends: [] };
        const busB = { id: 'busB', kind: 'bus', outputId: 'master', sends: [] };
        mocks.getAllTracks.mockReturnValue([busA, busB]);
        mocks.getTrackById.mockImplementation((trackId: string) => [busA, busB].find((track) => track.id === trackId));
        mocks.getAllSidechainRoutes.mockReturnValue([{ sourceTrackId: 'busA', targetTrackId: 'busB' }]);

        const didWrite = setSend('busB', 'busA', 0.5);

        expect(mocks.updateTrack).not.toHaveBeenCalled();
        expect(mocks.engineSetSend).not.toHaveBeenCalled();
        expect(didWrite).toBe(false);
    });
});
