import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';

import { type AudioEngine } from '../../../models/AudioEngineState';
import { audioRecordingStore } from '../../../stores/audioRecordingStore';
import { armPreparedAudioRecordingStart } from '../armPreparedAudioRecordingStart';
import { prepareAudioRecording } from '../prepareAudioRecording';
import { startAudioRecording } from '../recording';
import { activeSessions } from '../recordingSession';
import { releasePreparedAudioRecording } from '../releasePreparedAudioRecording';
import { stopAudioRecording } from '../stopAudioRecording';

vi.mock('#/infra/logger/appLogger', () => ({
    logger: {
        warn: vi.fn(),
        error: vi.fn(),
        info: vi.fn(),
        debug: vi.fn(),
    },
}));

const audioEngine = {
    context: {
        sampleRate: 48_000,
        createMediaStreamSource: vi.fn(() => ({
            connect: vi.fn(),
            disconnect: vi.fn(),
        })),
    },
} as unknown as AudioEngine;

type FakeWorker = {
    onmessage: ((event: { data: unknown }) => void) | null;
    onerror: ((event: unknown) => void) | null;
    postMessage: ReturnType<typeof vi.fn>;
    terminate: ReturnType<typeof vi.fn>;
};

type FakeWorkletNode = {
    port: {
        postMessage: ReturnType<typeof vi.fn>;
        onmessage: ((event: { data: unknown }) => void) | null;
    };
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
};

describe('prepareAudioRecording / armPreparedAudioRecordingStart / releasePreparedAudioRecording', () => {
    let mediaTrackStop: ReturnType<typeof vi.fn>;
    let workletNodes: FakeWorkletNode[];
    let workers: FakeWorker[];
    let autoWorkerReady: boolean;

    beforeEach(() => {
        vi.useFakeTimers();
        vi.clearAllMocks();
        fillAudioEngineToken(audioEngine);
        mediaTrackStop = vi.fn();
        workletNodes = [];
        workers = [];
        autoWorkerReady = true;

        Object.defineProperty(globalThis.navigator, 'mediaDevices', {
            value: {
                getUserMedia: vi.fn().mockResolvedValue({
                    getTracks: () => [{ stop: mediaTrackStop }],
                    getAudioTracks: () => [{ getSettings: () => ({ channelCount: 2 }) }],
                }),
            },
            configurable: true,
        });
        vi.stubGlobal('SharedArrayBuffer', ArrayBuffer);
        vi.stubGlobal(
            'Worker',
            class {
                onmessage: ((event: { data: unknown }) => void) | null = null;
                onerror: ((event: unknown) => void) | null = null;
                postMessage = vi.fn();
                terminate = vi.fn();
                constructor() {
                    workers.push(this);
                    if (autoWorkerReady) {
                        queueMicrotask(() => {
                            this.onmessage?.({ data: { type: 'ready' } });
                        });
                    }
                }
            }
        );
        vi.stubGlobal(
            'AudioWorkletNode',
            class {
                port = {
                    postMessage: vi.fn(),
                    onmessage: null as ((event: { data: unknown }) => void) | null,
                };
                connect = vi.fn();
                disconnect = vi.fn();
                constructor() {
                    workletNodes.push(this);
                }
            }
        );
        vi.stubGlobal('URL', class {});
    });

    afterEach(async () => {
        releasePreparedAudioRecording();
        const stopped = stopAudioRecording();
        vi.advanceTimersByTime(5_000);
        await stopped;
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it('consumes a slow-opening prepared session without re-calling getUserMedia and captures from exact startFrame', async () => {
        const delayedMic = Promise.withResolvers<MediaStream>();
        vi.mocked(globalThis.navigator.mediaDevices.getUserMedia).mockReturnValueOnce(delayedMic.promise);

        const preparing = prepareAudioRecording('track-1', 'mic-a');
        expect(globalThis.navigator.mediaDevices.getUserMedia).toHaveBeenCalledOnce();

        // Simulate 500 ms slow device open before punch-in.
        await vi.advanceTimersByTimeAsync(500);
        delayedMic.resolve({
            getTracks: () => [{ stop: mediaTrackStop }],
            getAudioTracks: () => [{ getSettings: () => ({ channelCount: 2 }) }],
        } as unknown as MediaStream);
        await expect(preparing).resolves.toBe(true);

        expect(armPreparedAudioRecordingStart('track-1', 48_000)).toBe(true);
        expect(workletNodes[0]?.port.postMessage).toHaveBeenCalledWith({
            type: 'start',
            startFrame: 48_000,
            allowLateStart: true,
        });
        expect(workers[0]?.postMessage).toHaveBeenCalledWith({ type: 'start' });

        // Starting the recording consumes the already-armed session without reopening getUserMedia.
        const observer = Object.assign(vi.fn(), { startFrame: 48_000, allowLateStart: true as const });
        await expect(startAudioRecording('track-1', vi.fn(), 'mic-a', observer)).resolves.toBe(true);
        expect(globalThis.navigator.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
        expect(observer).toHaveBeenCalledOnce();
        // Should not re-post 'start' when startFrame is unchanged.
        expect(
            workletNodes[0]?.port.postMessage.mock.calls.filter(
                (call) => (call[0] as { type: string }).type === 'start'
            )
        ).toHaveLength(1);
    });

    it('releases MediaStream tracks and terminates worker when cancelled during pending preparation', async () => {
        const pendingMic = Promise.withResolvers<MediaStream>();
        vi.mocked(globalThis.navigator.mediaDevices.getUserMedia).mockReturnValueOnce(pendingMic.promise);

        const preparing = prepareAudioRecording('track-cancel', 'mic-a');
        releasePreparedAudioRecording('track-cancel');
        await expect(preparing).resolves.toBe(false);

        pendingMic.resolve({
            getTracks: () => [{ stop: mediaTrackStop }],
            getAudioTracks: () => [{ getSettings: () => ({ channelCount: 2 }) }],
        } as unknown as MediaStream);

        await vi.waitFor(() => expect(mediaTrackStop).toHaveBeenCalledOnce());
        expect(workletNodes).toHaveLength(0);
    });

    it('terminates worker and stops stream when cancelled while worker is initializing', async () => {
        autoWorkerReady = false;
        const preparing = prepareAudioRecording('track-worker-cancel', 'mic-a');
        await vi.waitFor(() => expect(workers).toHaveLength(1));

        releasePreparedAudioRecording('track-worker-cancel');
        await expect(preparing).resolves.toBe(false);

        expect(workers[0]?.terminate).toHaveBeenCalledOnce();
        expect(workletNodes[0]?.disconnect).toHaveBeenCalledOnce();
        expect(mediaTrackStop).toHaveBeenCalledOnce();
    });

    it('keeps the MediaStream open across loop passes when next pass is prepared before stopAudioRecording', async () => {
        await expect(prepareAudioRecording('track-loop', 'mic-loop')).resolves.toBe(true);
        await expect(startAudioRecording('track-loop', vi.fn(), 'mic-loop')).resolves.toBe(true);
        expect(globalThis.navigator.mediaDevices.getUserMedia).toHaveBeenCalledOnce();

        // Prepare pass 2 BEFORE stopping pass 1, incrementing stream usage to 2.
        await expect(prepareAudioRecording('track-loop', 'mic-loop')).resolves.toBe(true);
        expect(globalThis.navigator.mediaDevices.getUserMedia).toHaveBeenCalledOnce();

        // Stop pass 1 and settle its worker.
        const stopPass1 = stopAudioRecording();
        workers[0]?.onmessage?.({ data: { type: 'error', message: 'end pass 1' } });
        await stopPass1;

        // Mic stream must stay open across the loop seam!
        expect(mediaTrackStop).not.toHaveBeenCalled();

        // Pass 2 promotes the prepared session with zero new getUserMedia call.
        await expect(startAudioRecording('track-loop', vi.fn(), 'mic-loop')).resolves.toBe(true);
        expect(globalThis.navigator.mediaDevices.getUserMedia).toHaveBeenCalledOnce();

        // Final stop with no next pass releases the stream.
        const stopPass2 = stopAudioRecording();
        workers[1]?.onmessage?.({ data: { type: 'error', message: 'end pass 2' } });
        await stopPass2;
        expect(mediaTrackStop).toHaveBeenCalledOnce();
    });

    it('rejects immediately on preparation failure and cleans up resources', async () => {
        vi.mocked(globalThis.navigator.mediaDevices.getUserMedia).mockRejectedValueOnce(new Error('device busy'));

        await expect(prepareAudioRecording('track-fail', 'mic-bad')).rejects.toThrow('device busy');

        // Also test worker init error cleanup.
        autoWorkerReady = false;
        const prepWorkerFail = prepareAudioRecording('track-worker-fail', 'mic-good');
        await vi.waitFor(() => expect(workers).toHaveLength(1));
        workers[0]?.onmessage?.({ data: { type: 'error', message: 'opfs denied' } });

        await expect(prepWorkerFail).rejects.toThrow('opfs denied');
        expect(workers[0]?.terminate).toHaveBeenCalledOnce();
        expect(mediaTrackStop).toHaveBeenCalledOnce();
    });

    it('cancels cleanly when stopAudioRecording runs synchronously right after startAudioRecording on a ready prepared session', async () => {
        await expect(prepareAudioRecording('track-sync-stop', 'mic-a')).resolves.toBe(true);

        const starting = startAudioRecording('track-sync-stop', vi.fn(), 'mic-a');
        const stopping = stopAudioRecording();
        expect(audioRecordingStore.value?.isRecording).toBe(false);
        expect(activeSessions.get('track-sync-stop')?.status).toBe('stopping');

        workers[0]?.onmessage?.({ data: { type: 'error', message: 'stopped' } });
        await expect(starting).resolves.toBe(true);
        await stopping;

        expect(activeSessions.has('track-sync-stop')).toBe(false);
        expect(audioRecordingStore.value?.isRecording).toBe(false);
        expect(mediaTrackStop).toHaveBeenCalledOnce();
    });
});
