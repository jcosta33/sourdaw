import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { RECORDING_RING_CONTROL_INTS } from '#/infra/audioWorklet/recordingRingLayout';
import { logger } from '#/infra/logger/appLogger';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';

import { type AudioEngine } from '../../../models/AudioEngineState';
import { formatAudioInputSelection } from '../../../models/AudioInputSelection';
import { parseRecordingTempId, recordingLockName, recordingMetaFileName } from '../../../models/RecordingRecovery';
import { storeRecordingSampleCount, storeRecordingSampleZeroContextFrame } from '../../../models/RecordingRingProtocol';
import { startAudioRecording } from '../recording';
import { stopAudioRecording } from '../stopAudioRecording';

vi.mock('#/infra/logger/appLogger', () => ({
    logger: {
        warn: vi.fn(),
        error: vi.fn(),
        info: vi.fn(),
    },
}));

const audioEngine = {
    context: {
        sampleRate: 48000,
        createMediaStreamSource: vi.fn(() => ({
            connect: vi.fn(),
        })),
        createBuffer: vi.fn(),
    },
    ensureTrackStrip: vi.fn(() => ({
        gainNode: { connect: vi.fn() },
    })),
} as unknown as AudioEngine;

beforeEach(() => {
    fillAudioEngineToken(audioEngine);
});

function make_media_stream_source(disconnect: () => void = vi.fn()): MediaStreamAudioSourceNode {
    return {
        context: {} as BaseAudioContext,
        numberOfInputs: 0,
        numberOfOutputs: 1,
        channelCount: 2,
        channelCountMode: 'max',
        channelInterpretation: 'speakers',
        connect: vi.fn(),
        disconnect,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(() => true),
        mediaStream: {} as MediaStream,
    };
}

describe('startAudioRecording', () => {
    beforeEach(() => {
        Object.defineProperty(globalThis.navigator, 'mediaDevices', {
            value: {
                getUserMedia: vi.fn().mockRejectedValue(new Error('mic denied')),
            },
            configurable: true,
        });
    });

    it('rejects with the microphone failure as its cause and leaves the logging to the caller', async () => {
        const onComplete = vi.fn();

        const starting = startAudioRecording('track-1', onComplete);

        await expect(starting).rejects.toThrow('Failed to start recording on track track-1');
        await expect(starting).rejects.toMatchObject({ cause: new Error('mic denied') });
        expect(logger.error).not.toHaveBeenCalled();
        expect(onComplete).not.toHaveBeenCalled();
        expect(audioEngine.ensureTrackStrip).not.toHaveBeenCalled();
    });
});

describe('startAudioRecording', () => {
    let media_track_stop: ReturnType<typeof vi.fn>;
    let worklet_nodes: Array<{
        options?: AudioWorkletNodeOptions;
        port: { postMessage: ReturnType<typeof vi.fn>; onmessage: ((event: { data: unknown }) => void) | null };
        emit: (data: unknown) => void;
    }>;
    let worker_instances: Array<{
        postMessage: ReturnType<typeof vi.fn>;
    }>;

    beforeEach(() => {
        vi.useFakeTimers();
        vi.clearAllMocks();
        media_track_stop = vi.fn();
        worklet_nodes = [];
        worker_instances = [];
        Object.defineProperty(globalThis.navigator, 'mediaDevices', {
            value: {
                getUserMedia: vi.fn().mockResolvedValue({
                    getTracks: () => [{ stop: media_track_stop }],
                    getAudioTracks: () => [{ getSettings: () => ({ channelCount: 2 }) }],
                }),
            },
            configurable: true,
        });
        vi.mocked(audioEngine.context.createMediaStreamSource).mockReturnValue(make_media_stream_source());
        vi.stubGlobal('SharedArrayBuffer', ArrayBuffer);
        vi.stubGlobal(
            'Worker',
            class {
                onmessage: ((event: { data: unknown }) => void) | null = null;
                postMessage = vi.fn();
                terminate = vi.fn();
                constructor() {
                    worker_instances.push(this);
                    setTimeout(() => {
                        this.onmessage?.({ data: { type: 'ready' } });
                    }, 0);
                }
            }
        );
        vi.stubGlobal(
            'AudioWorkletNode',
            class {
                port: {
                    postMessage: ReturnType<typeof vi.fn>;
                    onmessage: ((event: { data: unknown }) => void) | null;
                } = { postMessage: vi.fn(), onmessage: null };
                connect = vi.fn();
                disconnect = vi.fn();
                constructor(
                    _context: BaseAudioContext,
                    _name: string,
                    readonly options?: AudioWorkletNodeOptions
                ) {
                    worklet_nodes.push(this);
                }
                emit(data: unknown): void {
                    this.port.onmessage?.({ data });
                }
            }
        );
        vi.stubGlobal('URL', class {});
    });

    afterEach(async () => {
        const stopped = stopAudioRecording();
        vi.advanceTimersByTime(5_000);
        await stopped;
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it('requests an explicitly provided input device', async () => {
        await startAudioRecording('track-explicit', vi.fn(), 'dev-123');

        expect(globalThis.navigator.mediaDevices.getUserMedia).toHaveBeenCalledWith({
            audio: {
                echoCancellation: false,
                noiseSuppression: false,
                autoGainControl: false,
                channelCount: { ideal: 2 },
                deviceId: { exact: 'dev-123' },
            },
        });
    });

    it('connects the capture source only to the recording worklet, never to the audible strip', async () => {
        const source = make_media_stream_source();
        vi.mocked(audioEngine.context.createMediaStreamSource).mockReturnValue(source);

        await expect(startAudioRecording('track-capture-only', vi.fn())).resolves.toBe(true);

        // The session source's only edge is the capture edge into the worklet.
        // The strip is not touched at all: listening edges belong to the
        // input-monitoring repository, which respects the monitoring mode.
        expect(vi.mocked(source.connect).mock.calls.map((call) => call[0])).toEqual([worklet_nodes[0]]);
        expect(audioEngine.ensureTrackStrip).not.toHaveBeenCalled();
    });

    it('should release the shared stream when start fails after microphone acquisition', async () => {
        vi.mocked(audioEngine.context.createMediaStreamSource).mockImplementationOnce(() => {
            throw new Error('source creation failed');
        });

        await expect(startAudioRecording('track-source-fail', vi.fn())).rejects.toMatchObject({
            cause: new Error('source creation failed'),
        });

        expect(media_track_stop).toHaveBeenCalledTimes(1);
        expect(audioEngine.ensureTrackStrip).not.toHaveBeenCalled();

        await expect(startAudioRecording('track-source-fail', vi.fn())).resolves.toBe(true);
        expect(globalThis.navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(2);
    });

    it('cancels a recording start still waiting for microphone access', async () => {
        let grantMicrophone: ((stream: MediaStream) => void) | undefined;
        vi.mocked(globalThis.navigator.mediaDevices.getUserMedia).mockReturnValueOnce(
            new Promise<MediaStream>((resolve) => {
                grantMicrophone = resolve;
            })
        );
        const starting = startAudioRecording('track-pending', vi.fn());

        await Promise.resolve(stopAudioRecording());
        const grant = grantMicrophone;
        if (!grant) {
            throw new Error('Expected microphone request to be pending');
        }
        grant({ getTracks: () => [{ stop: media_track_stop }] } as unknown as MediaStream);

        await expect(starting).resolves.toBe(false);
        expect(audioEngine.ensureTrackStrip).not.toHaveBeenCalled();
        expect(media_track_stop).toHaveBeenCalledOnce();
    });

    it('rejects a microphone failure that arrives after a stop during its request', async () => {
        const request = Promise.withResolvers<MediaStream>();
        vi.mocked(globalThis.navigator.mediaDevices.getUserMedia).mockReturnValueOnce(request.promise);
        const starting = startAudioRecording('track-denied-after-stop', vi.fn());

        await Promise.resolve(stopAudioRecording());
        request.reject(new Error('microphone permission denied'));

        // The generation a stop moves also moves on a punch-out, a seek or a
        // repair, so the caller, not the recorder, decides who stopped.
        await expect(starting).rejects.toMatchObject({ cause: new Error('microphone permission denied') });
        expect(logger.error).not.toHaveBeenCalled();
        expect(audioEngine.context.createMediaStreamSource).not.toHaveBeenCalled();
        expect(worklet_nodes).toEqual([]);
        expect(media_track_stop).not.toHaveBeenCalled();
        await expect(startAudioRecording('track-denied-after-stop', vi.fn())).resolves.toBe(true);
    });

    it('waits for a stopping session before restarting the same track', async () => {
        await expect(startAudioRecording('track-restart', vi.fn())).resolves.toBe(true);

        const stopping = stopAudioRecording();
        const restarting = startAudioRecording('track-restart', vi.fn());
        await Promise.resolve();

        expect(globalThis.navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(5_000);
        await stopping;

        await expect(restarting).resolves.toBe(true);
        expect(globalThis.navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(2);
    });

    it('refuses quietly when a stop moves the generation during the same-track wait', async () => {
        await expect(startAudioRecording('track-wait-stop', vi.fn())).resolves.toBe(true);

        const stopping = stopAudioRecording();
        const restarting = startAudioRecording('track-wait-stop', vi.fn());
        await Promise.resolve();
        void stopAudioRecording();

        await vi.advanceTimersByTimeAsync(5_000);
        await stopping;

        await expect(restarting).resolves.toBe(false);
        expect(globalThis.navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
    });

    it('acquires distinct streams for tracks assigned distinct inputs', async () => {
        const streamA = { getTracks: () => [{ stop: media_track_stop }] } as unknown as MediaStream;
        const streamB = { getTracks: () => [{ stop: media_track_stop }] } as unknown as MediaStream;
        const getUserMedia = vi.mocked(globalThis.navigator.mediaDevices.getUserMedia);
        getUserMedia.mockImplementation((request?: MediaStreamConstraints) => {
            const audio = request?.audio;
            const deviceId = typeof audio === 'object' ? audio.deviceId : undefined;
            const exact =
                typeof deviceId === 'object' && deviceId !== null && !Array.isArray(deviceId)
                    ? deviceId.exact
                    : undefined;
            const selected = exact === 'dev-b' ? streamB : streamA;
            return Promise.resolve(selected);
        });

        await expect(startAudioRecording('track-input-a', vi.fn(), 'dev-a')).resolves.toBe(true);
        await expect(startAudioRecording('track-input-b', vi.fn(), 'dev-b')).resolves.toBe(true);

        expect(getUserMedia).toHaveBeenCalledTimes(2);
        const firstCall = getUserMedia.mock.calls[0];
        const secondCall = getUserMedia.mock.calls[1];
        if (firstCall === undefined || secondCall === undefined) {
            throw new Error('Expected two acquisition calls');
        }
        expect(firstCall[0]?.audio).toEqual({
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
            channelCount: { ideal: 2 },
            deviceId: { exact: 'dev-a' },
        });
        expect(secondCall[0]?.audio).toEqual({
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
            channelCount: { ideal: 2 },
            deviceId: { exact: 'dev-b' },
        });
        expect(vi.mocked(audioEngine.context.createMediaStreamSource)).toHaveBeenNthCalledWith(1, streamA);
        expect(vi.mocked(audioEngine.context.createMediaStreamSource)).toHaveBeenNthCalledWith(2, streamB);
    });

    it('shares one cached stream across concurrent starts on the same input', async () => {
        let grantMicrophone: ((stream: MediaStream) => void) | undefined;
        vi.mocked(globalThis.navigator.mediaDevices.getUserMedia).mockImplementationOnce(
            () =>
                new Promise<MediaStream>((resolve) => {
                    grantMicrophone = resolve;
                })
        );
        const sharedStream = { getTracks: () => [{ stop: media_track_stop }] } as unknown as MediaStream;

        const first = startAudioRecording('track-same-a', vi.fn(), 'dev-shared');
        const second = startAudioRecording('track-same-b', vi.fn(), 'dev-shared');
        const grant = grantMicrophone;
        if (!grant) {
            throw new Error('Expected a pending microphone request');
        }
        grant(sharedStream);

        await expect(first).resolves.toBe(true);
        await expect(second).resolves.toBe(true);
        expect(globalThis.navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
    });

    it('shares one pending microphone request across two concurrent starts', async () => {
        let grantMicrophone: ((stream: MediaStream) => void) | undefined;
        vi.mocked(globalThis.navigator.mediaDevices.getUserMedia).mockImplementationOnce(
            () =>
                new Promise<MediaStream>((resolve) => {
                    grantMicrophone = resolve;
                })
        );
        const sharedStream = { getTracks: () => [{ stop: media_track_stop }] } as unknown as MediaStream;

        const first = startAudioRecording('track-share-a', vi.fn());
        const second = startAudioRecording('track-share-b', vi.fn());

        expect(globalThis.navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
        const grant = grantMicrophone;
        if (!grant) {
            throw new Error('Expected a pending microphone request');
        }
        grant(sharedStream);

        await expect(first).resolves.toBe(true);
        await expect(second).resolves.toBe(true);
        expect(vi.mocked(audioEngine.context.createMediaStreamSource)).toHaveBeenNthCalledWith(1, sharedStream);
        expect(vi.mocked(audioEngine.context.createMediaStreamSource)).toHaveBeenNthCalledWith(2, sharedStream);
    });

    it('stops the acquired stream exactly once and reacquires fresh when both concurrent sessions end', async () => {
        let grantMicrophone: ((stream: MediaStream) => void) | undefined;
        vi.mocked(globalThis.navigator.mediaDevices.getUserMedia).mockImplementationOnce(
            () =>
                new Promise<MediaStream>((resolve) => {
                    grantMicrophone = resolve;
                })
        );
        const sharedStream = { getTracks: () => [{ stop: media_track_stop }] } as unknown as MediaStream;

        const first = startAudioRecording('track-both-a', vi.fn());
        const second = startAudioRecording('track-both-b', vi.fn());
        const grant = grantMicrophone;
        if (!grant) {
            throw new Error('Expected a pending microphone request');
        }
        grant(sharedStream);

        await expect(first).resolves.toBe(true);
        await expect(second).resolves.toBe(true);

        // Left in flight: the workers never deliver here, so the afterEach flush timeout settles the stop.
        void stopAudioRecording();
        for (const worklet of worklet_nodes) {
            worklet.emit({ type: 'stopped', publishedSampleCount: 0 });
        }
        expect(media_track_stop).toHaveBeenCalledTimes(1);

        await expect(startAudioRecording('track-both-c', vi.fn())).resolves.toBe(true);
        expect(globalThis.navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(2);
    });

    it('acquires the take Web Lock and writes arrangement recovery metadata before starting the worker', async () => {
        const originalStorage = Object.getOwnPropertyDescriptor(navigator, 'storage');
        const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
        const files = new Map<string, string>();
        const events: string[] = [];
        const lockManager = createControlledLockManager();
        Object.defineProperty(navigator, 'locks', { configurable: true, value: lockManager.locks });
        Object.defineProperty(navigator, 'storage', {
            configurable: true,
            value: {
                getDirectory: async () => ({
                    getFileHandle: async (name: string) => ({
                        createWritable: async () => {
                            let content = '';
                            return {
                                write: async (chunk: string) => {
                                    content = chunk;
                                },
                                close: async () => {
                                    events.push(`meta:${name}`);
                                    files.set(name, content);
                                },
                                abort: async () => {},
                            };
                        },
                    }),
                    removeEntry: async (name: string) => {
                        files.delete(name);
                    },
                }),
            },
        });
        let workerInitTempFile: string | undefined;
        vi.stubGlobal(
            'Worker',
            class {
                onmessage: ((event: { data: unknown }) => void) | null = null;
                postMessage = vi.fn((msg: { type: string; tempFile?: string }) => {
                    if (msg.type === 'init' && msg.tempFile) {
                        workerInitTempFile = msg.tempFile;
                        events.push(`worker-init:${msg.tempFile}`);
                    }
                });
                terminate = vi.fn();
            }
        );

        try {
            const captureClockObserver = Object.assign(vi.fn(), {
                recoveryMetadata: {
                    projectId: 'proj-42',
                    trackName: 'Bass',
                    startBeat: 16,
                    latencySeconds: 0.008,
                    startedAtMs: 1_700_000_000_000,
                },
            });
            const started = await startAudioRecording('track-meta', vi.fn(), null, captureClockObserver);
            expect(started).toBe(true);
            if (!workerInitTempFile) {
                throw new Error('Expected worker init tempFile');
            }
            const takeId = parseRecordingTempId(workerInitTempFile);
            if (!takeId) {
                throw new Error(`Expected valid tempFile, got ${workerInitTempFile}`);
            }
            const metaName = recordingMetaFileName(takeId);
            expect(events).toEqual([`meta:${metaName}`, `worker-init:${workerInitTempFile}`]);
            expect(JSON.parse(files.get(metaName) ?? '{}')).toEqual({
                version: 1,
                takeId,
                tempFile: workerInitTempFile,
                projectId: 'proj-42',
                trackId: 'track-meta',
                trackName: 'Bass',
                startBeat: 16,
                sampleRate: 48000,
                channelCount: 2,
                latencySeconds: 0.008,
                startedAtMs: 1_700_000_000_000,
                source: 'arrangement',
            });
            const availableWhileRecording = await lockManager.locks.request(
                recordingLockName(takeId),
                { ifAvailable: true },
                (lock) => Boolean(lock)
            );
            expect(availableWhileRecording).toBe(false);

            const stopping = stopAudioRecording();
            await vi.advanceTimersByTimeAsync(5_000);
            await stopping;
            await vi.advanceTimersByTimeAsync(0);

            const availableAfterStop = await lockManager.locks.request(
                recordingLockName(takeId),
                { ifAvailable: true },
                (lock) => Boolean(lock)
            );
            expect(availableAfterStop).toBe(true);
            expect(files.has(metaName)).toBe(false);
        } finally {
            if (originalStorage) {
                Object.defineProperty(navigator, 'storage', originalStorage);
            } else {
                Reflect.deleteProperty(navigator, 'storage');
            }
            if (originalLocks) {
                Object.defineProperty(navigator, 'locks', originalLocks);
            } else {
                Reflect.deleteProperty(navigator, 'locks');
            }
        }
    });

    it('configures stereo capture, mono 1-channel fallback, mono-1, and mono-2 with shared stream reuse', async () => {
        const stereoStream = {
            getTracks: () => [{ stop: media_track_stop }],
            getAudioTracks: () => [{ getSettings: () => ({ channelCount: 2 }) }],
        } as unknown as MediaStream;
        const monoOnlyStream = {
            getTracks: () => [{ stop: media_track_stop }],
            getAudioTracks: () => [{ getSettings: () => ({ channelCount: 1 }) }],
        } as unknown as MediaStream;
        const getUserMedia = vi.mocked(globalThis.navigator.mediaDevices.getUserMedia);
        getUserMedia.mockImplementation((request?: MediaStreamConstraints) => {
            const audio = request?.audio;
            const deviceId = typeof audio === 'object' ? audio.deviceId : undefined;
            const exact =
                typeof deviceId === 'object' && deviceId !== null && !Array.isArray(deviceId)
                    ? deviceId.exact
                    : undefined;
            return Promise.resolve(exact === 'mono-dev' ? monoOnlyStream : stereoStream);
        });

        await expect(startAudioRecording('track-stereo', vi.fn(), 'stereo-dev')).resolves.toBe(true);
        await expect(
            startAudioRecording('track-mono1', vi.fn(), formatAudioInputSelection('stereo-dev', 'mono-1'))
        ).resolves.toBe(true);
        await expect(
            startAudioRecording('track-mono2', vi.fn(), formatAudioInputSelection('stereo-dev', 'mono-2'))
        ).resolves.toBe(true);
        await expect(startAudioRecording('track-fallback', vi.fn(), 'mono-dev')).resolves.toBe(true);

        expect(getUserMedia).toHaveBeenCalledTimes(2);
        expect(worklet_nodes.map((node) => node.options)).toEqual([
            {
                numberOfInputs: 1,
                numberOfOutputs: 0,
                channelCount: 2,
                channelCountMode: 'explicit',
                channelInterpretation: 'discrete',
            },
            {
                numberOfInputs: 1,
                numberOfOutputs: 0,
                channelCount: 1,
                channelCountMode: 'explicit',
                channelInterpretation: 'discrete',
            },
            {
                numberOfInputs: 1,
                numberOfOutputs: 0,
                channelCount: 2,
                channelCountMode: 'explicit',
                channelInterpretation: 'discrete',
            },
            {
                numberOfInputs: 1,
                numberOfOutputs: 0,
                channelCount: 1,
                channelCountMode: 'explicit',
                channelInterpretation: 'discrete',
            },
        ]);
        expect(worklet_nodes.map((node) => node.port.postMessage.mock.calls[0]?.[0])).toEqual([
            { type: 'init', sab: expect.any(ArrayBuffer), channelCount: 2 },
            { type: 'init', sab: expect.any(ArrayBuffer), channelCount: 1 },
            { type: 'init', sab: expect.any(ArrayBuffer), channelCount: 1, inputChannel: 1 },
            { type: 'init', sab: expect.any(ArrayBuffer), channelCount: 1 },
        ]);
        expect(worker_instances.map((worker) => worker.postMessage.mock.calls[0]?.[0])).toEqual([
            expect.objectContaining({ type: 'init', channelCount: 2 }),
            expect.objectContaining({ type: 'init', channelCount: 1 }),
            expect.objectContaining({ type: 'init', channelCount: 1 }),
            expect.objectContaining({ type: 'init', channelCount: 1 }),
        ]);
    });

    it('reports capturedThroughContextSeconds in frames for a stereo session via onCaptureClock', async () => {
        let readCaptureClock:
            | (() =>
                  | { status: 'pending' | 'retry' | 'unavailable' }
                  | { status: 'captured'; contextSeconds: number; capturedThroughContextSeconds: number })
            | undefined;
        await expect(
            startAudioRecording('track-stereo-clock', vi.fn(), 'stereo-dev', (readStart) => {
                readCaptureClock = readStart;
            })
        ).resolves.toBe(true);

        const init = worklet_nodes[0]?.port.postMessage.mock.calls[0]?.[0] as {
            sab: SharedArrayBuffer;
            channelCount?: number;
        };
        expect(init.channelCount).toBe(2);
        const control = new Int32Array(init.sab, 0, RECORDING_RING_CONTROL_INTS);
        storeRecordingSampleZeroContextFrame(control, 100);
        storeRecordingSampleCount(control, 240);

        expect(readCaptureClock?.()).toEqual({
            status: 'captured',
            contextSeconds: 100 / 48000,
            capturedThroughContextSeconds: (100 + 120) / 48000,
        });
    });
});
