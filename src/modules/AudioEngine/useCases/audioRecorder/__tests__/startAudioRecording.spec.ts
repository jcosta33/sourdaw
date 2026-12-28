import { describe, it, expect, vi, beforeEach } from 'vitest';

import { startAudioRecording as startAudioRecordingRepo } from '../../../repositories/audioRecorder/recording';
import { getSelectedInputId } from '../../audioDeviceSelection/getSelectedInputId';
import { startAudioRecording } from '../startAudioRecording';

const mocks = vi.hoisted(() => ({
    startInputMonitoring: vi.fn(),
    stopTrackInputMonitoring: vi.fn(),
    tracks: [] as Array<{ id: string; inputMonitoring: string }>,
    loggerError: vi.fn(),
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { warn: vi.fn(), error: mocks.loggerError, info: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../../repositories/audioRecorder/recording', () => ({
    startAudioRecording: vi.fn(),
}));

vi.mock('../../audioDeviceSelection/getSelectedInputId', () => ({
    getSelectedInputId: vi.fn(),
}));

vi.mock('../startInputMonitoring', () => ({
    startInputMonitoring: mocks.startInputMonitoring,
}));

vi.mock('../stopTrackInputMonitoring', () => ({
    stopTrackInputMonitoring: mocks.stopTrackInputMonitoring,
}));

vi.mock('#/modules/Arrangement/stores', () => ({
    trackStore: { value: { tracks: mocks.tracks } },
}));

describe('startAudioRecording', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.tracks.length = 0;
        vi.mocked(startAudioRecordingRepo).mockResolvedValue(true);
        vi.mocked(getSelectedInputId).mockReturnValue('selected-input');
    });

    it('should preserve an explicit input id', async () => {
        const on_terminal = vi.fn();

        await startAudioRecording('track-1', on_terminal, 'explicit-input');

        expect(getSelectedInputId).not.toHaveBeenCalled();
        expect(startAudioRecordingRepo).toHaveBeenCalledWith('track-1', on_terminal, 'explicit-input');
    });

    it('should preserve null as the default-device input id', async () => {
        const on_terminal = vi.fn();

        await startAudioRecording('track-1', on_terminal, null);

        expect(getSelectedInputId).not.toHaveBeenCalled();
        expect(startAudioRecordingRepo).toHaveBeenCalledWith('track-1', on_terminal, null);
    });

    it('should resolve omitted input ids from the selected input use case', async () => {
        const on_terminal = vi.fn();

        await startAudioRecording('track-1', on_terminal);

        expect(getSelectedInputId).toHaveBeenCalledTimes(1);
        expect(startAudioRecordingRepo).toHaveBeenCalledWith('track-1', on_terminal, 'selected-input');
    });

    it('should resolve undefined input ids from the selected input use case', async () => {
        const on_terminal = vi.fn();

        await startAudioRecording('track-1', on_terminal, undefined);

        expect(getSelectedInputId).toHaveBeenCalledTimes(1);
        expect(startAudioRecordingRepo).toHaveBeenCalledWith('track-1', on_terminal, 'selected-input');
    });

    it('forwards the capture clock observer as the fourth argument', async () => {
        const onTerminal = vi.fn();
        const onCaptureClock = vi.fn();

        await startAudioRecording('track-1', onTerminal, null, onCaptureClock);

        expect(startAudioRecordingRepo).toHaveBeenCalledExactlyOnceWith('track-1', onTerminal, null, onCaptureClock);
    });

    it('forwards the callable observer with its browser Stop ownership predicate', async () => {
        const onTerminal = vi.fn();
        const hasBrowserStopClock = vi.fn(() => true);
        const onCaptureClock = Object.assign(vi.fn(), { hasBrowserStopClock });

        await startAudioRecording('track-1', onTerminal, null, onCaptureClock);

        expect(startAudioRecordingRepo).toHaveBeenCalledExactlyOnceWith('track-1', onTerminal, null, onCaptureClock);
        expect(onCaptureClock.hasBrowserStopClock).toBe(hasBrowserStopClock);
        onCaptureClock();
        expect(onCaptureClock).toHaveBeenCalledOnce();
    });

    describe('mode-respecting listening path', () => {
        it('opens the one intentional listening path for an On track', async () => {
            mocks.tracks.push({ id: 'track-1', inputMonitoring: 'on' });

            await expect(startAudioRecording('track-1', vi.fn())).resolves.toBe(true);

            expect(mocks.startInputMonitoring).toHaveBeenCalledWith('track-1', 'selected-input');
            expect(mocks.stopTrackInputMonitoring).not.toHaveBeenCalled();
        });

        it('leaves an Auto track’s listening edge to the Auto monitoring owner', async () => {
            mocks.tracks.push({ id: 'track-1', inputMonitoring: 'auto' });

            await expect(startAudioRecording('track-1', vi.fn())).resolves.toBe(true);

            expect(mocks.startInputMonitoring).not.toHaveBeenCalled();
            expect(mocks.stopTrackInputMonitoring).not.toHaveBeenCalled();
        });

        it('keeps an Off capture silent by removing any stray listening edge', async () => {
            mocks.tracks.push({ id: 'track-1', inputMonitoring: 'off' });

            await expect(startAudioRecording('track-1', vi.fn())).resolves.toBe(true);

            expect(mocks.stopTrackInputMonitoring).toHaveBeenCalledWith('track-1');
            expect(mocks.startInputMonitoring).not.toHaveBeenCalled();
        });

        it('defaults a missing track to no listening edge', async () => {
            await expect(startAudioRecording('track-1', vi.fn())).resolves.toBe(true);

            expect(mocks.stopTrackInputMonitoring).toHaveBeenCalledWith('track-1');
            expect(mocks.startInputMonitoring).not.toHaveBeenCalled();
        });

        it('engages no listening path when admission fails', async () => {
            mocks.tracks.push({ id: 'track-1', inputMonitoring: 'on' });
            vi.mocked(startAudioRecordingRepo).mockResolvedValueOnce(false);

            await expect(startAudioRecording('track-1', vi.fn())).resolves.toBe(false);

            expect(mocks.startInputMonitoring).not.toHaveBeenCalled();
            expect(mocks.stopTrackInputMonitoring).not.toHaveBeenCalled();
        });

        it('propagates a failed start and engages no listening path', async () => {
            mocks.tracks.push({ id: 'track-1', inputMonitoring: 'on' });
            const failure = new Error('input could not open');
            vi.mocked(startAudioRecordingRepo).mockRejectedValueOnce(failure);

            await expect(startAudioRecording('track-1', vi.fn())).rejects.toBe(failure);

            expect(mocks.startInputMonitoring).not.toHaveBeenCalled();
            expect(mocks.stopTrackInputMonitoring).not.toHaveBeenCalled();
        });

        it('keeps an admitted recording and logs when the listening path fails', async () => {
            mocks.tracks.push({ id: 'track-1', inputMonitoring: 'off' });
            const failure = new Error('listening edge teardown failed');
            mocks.stopTrackInputMonitoring.mockImplementationOnce(() => {
                throw failure;
            });

            await expect(startAudioRecording('track-1', vi.fn())).resolves.toBe(true);

            expect(mocks.stopTrackInputMonitoring).toHaveBeenCalledWith('track-1');
            expect(mocks.loggerError).toHaveBeenCalledTimes(1);
            expect(mocks.loggerError.mock.calls[0]?.[0]).toMatchObject({ cause: failure });
        });

        it('reads the mode after admission so a flip made while the grant was pending wins', async () => {
            mocks.tracks.push({ id: 'track-1', inputMonitoring: 'on' });
            let admitRecording!: (admitted: boolean) => void;
            vi.mocked(startAudioRecordingRepo).mockReturnValueOnce(
                new Promise<boolean>((resolve) => {
                    admitRecording = resolve;
                })
            );

            const starting = startAudioRecording('track-1', vi.fn());
            await Promise.resolve();
            mocks.tracks.length = 0;
            mocks.tracks.push({ id: 'track-1', inputMonitoring: 'off' });
            admitRecording(true);
            await starting;

            expect(mocks.stopTrackInputMonitoring).toHaveBeenCalledWith('track-1');
            expect(mocks.startInputMonitoring).not.toHaveBeenCalled();
        });
    });
});
