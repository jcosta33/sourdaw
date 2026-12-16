import { describe, it, expect, vi, beforeEach } from 'vitest';

import { ensureBusStrip } from '../busControls/ensureBusStrip';
import { removeSend } from '../busControls/removeSend';
import { sendTargetStripProjection } from '../busControls/sendTargetStripProjection';
import { setBusGain } from '../busControls/setBusGain';
import { setSend } from '../busControls/setSend';

const mocks = vi.hoisted(() => ({
    ensureBusStripEngine: vi.fn(),
    setBusGainEngine: vi.fn(),
    setSendEngine: vi.fn(),
    removeSendEngine: vi.fn(),
    getTrackStrip: vi.fn<(trackId: string) => { trackId: string } | undefined>(),
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    ensureBusStrip: mocks.ensureBusStripEngine,
    setBusGain: mocks.setBusGainEngine,
    setSend: mocks.setSendEngine,
    removeSend: mocks.removeSendEngine,
    getTrackStrip: mocks.getTrackStrip,
}));

describe('busControls', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getTrackStrip.mockReturnValue({ trackId: 'bus-1' });
        sendTargetStripProjection.configure(vi.fn());
    });

    it('ensureBusStrip forwards bus id to engine', () => {
        ensureBusStrip('bus-1');
        expect(mocks.ensureBusStripEngine).toHaveBeenCalledWith('bus-1');
    });

    it('setBusGain forwards bus id and gain', () => {
        setBusGain('bus-1', 0.7);
        expect(mocks.setBusGainEngine).toHaveBeenCalledWith('bus-1', 0.7);
    });

    it('setSend forwards source/bus/level with default preFader=false', () => {
        setSend('t1', 'bus-1', 0.5);
        expect(mocks.setSendEngine).toHaveBeenCalledWith('t1', 'bus-1', 0.5, false);
    });

    it('setSend supports preFader=true', () => {
        setSend('t1', 'bus-1', 0.5, true);
        expect(mocks.setSendEngine).toHaveBeenCalledWith('t1', 'bus-1', 0.5, true);
    });

    it('setSend invokes configured sendTargetStripProjection projector before setSendEngine', () => {
        const projector = vi.fn();
        sendTargetStripProjection.configure(projector);

        setSend('t1', 'bus-1', 0.5, true);

        expect(projector).toHaveBeenCalledWith('t1', 'bus-1');
        expect(mocks.setSendEngine).toHaveBeenCalledWith('t1', 'bus-1', 0.5, true);
        expect(projector.mock.invocationCallOrder[0]).toBeLessThan(mocks.setSendEngine.mock.invocationCallOrder[0]!);
    });

    it('setSend skips setSendEngine when target bus strip remains absent after projection', () => {
        const projector = vi.fn();
        sendTargetStripProjection.configure(projector);
        mocks.getTrackStrip.mockReturnValue(undefined);

        setSend('t1', 'bus-1', 0.5, true);

        expect(projector).toHaveBeenCalledWith('t1', 'bus-1');
        expect(mocks.setSendEngine).not.toHaveBeenCalled();
    });

    it('throws when sendTargetStripProjection is read or invoked before configureAudioEngineRuntime', async () => {
        vi.resetModules();
        const { sendTargetStripProjection: freshProjection } = await import('../busControls/sendTargetStripProjection');
        const { setSend: freshSetSend } = await import('../busControls/setSend');

        expect(() => freshProjection.ensureTargetStrip('t1', 'bus-1', 'testCaller')).toThrow(
            /testCaller: sendTargetStripProjection.*configureAudioEngineRuntime/
        );
        expect(() => freshSetSend('t1', 'bus-1', 0.5)).toThrow(
            /Routing\/useCases\.setSend: sendTargetStripProjection.*configureAudioEngineRuntime/
        );
    });

    it('removeSend forwards source track id and bus id to engine', () => {
        removeSend('t1', 'bus-1');
        expect(mocks.removeSendEngine).toHaveBeenCalledWith('t1', 'bus-1');
    });
});
