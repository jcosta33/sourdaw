import { type JSHandle, type Page } from 'playwright';

export const RECEIVE_WORKLET = `
class Receive extends AudioWorkletProcessor {
    constructor() {
        super();
        this.pending = null;
        this.ring = new Float32Array(262144);
        this.end = null;
        this.first = null;
        this.clockReversed = false;
        this.port.onmessage = ({ data }) => {
            this.pending = { fresh: data.start === 0, start: data.start === 0 ? null : data.start, count: data.count };
        };
    }
    failRead(error) {
        this.port.postMessage({ error });
        this.pending = null;
    }
    discardSegment(nextFrame) {
        this.first = null;
        const pending = this.pending;
        if (pending) {
            if (pending.fresh) {
                pending.start = null;
            } else if (pending.start < nextFrame) {
                this.failRead(
                    this.end !== null && pending.start + pending.count <= this.end
                        ? 'capture-window-stale'
                        : 'capture-continuity-lost'
                );
            }
        }
        this.end = nextFrame;
    }
    process(inputs) {
        if (this.clockReversed || (this.end !== null && currentFrame < this.end)) {
            this.clockReversed = true;
            if (this.pending) {
                this.failRead('capture-continuity-lost');
            }
            return true;
        }
        if (this.end !== null && currentFrame > this.end) {
            this.discardSegment(currentFrame);
        }
        const channels = inputs[0];
        if (!channels || channels.length === 0) {
            this.discardSegment(currentFrame + 128);
            return true;
        }
        for (const channel of channels) {
            if (channel.length !== 128) {
                this.discardSegment(currentFrame + 128);
                return true;
            }
        }
        for (let i = 0; i < 128; i++) {
            let value = 0;
            for (const channel of channels) {
                value += channel[i] / channels.length;
            }
            if (!Number.isFinite(value)) {
                this.discardSegment(currentFrame + 128);
                return true;
            }
            this.ring[(currentFrame + i) % this.ring.length] = value;
        }
        if (this.first === null) {
            this.first = currentFrame;
        }
        this.end = currentFrame + 128;
        const pending = this.pending;
        if (!pending) {
            return true;
        }
        pending.start ??= currentFrame;
        if (pending.start < this.first || pending.start < this.end - this.ring.length) {
            this.failRead('capture-window-stale');
        } else if (this.end >= pending.start + pending.count) {
            const values = new Float32Array(pending.count);
            for (let i = 0; i < pending.count; i++) {
                values[i] = this.ring[(pending.start + i) % this.ring.length];
            }
            this.port.postMessage({ firstFrame: pending.start,
                endFrame: pending.start + pending.count, sampleRate, values }, [values.buffer]);
            this.pending = null;
        }
        return true;
    }
}
registerProcessor('sourdaw-observer-receive', Receive);
`;

const BLACKHOLE_INPUT = 'BlackHole 2ch';
const INPUT_FAILURES = [
    'capture-media-devices-unavailable',
    'capture-device-enumeration-failed',
    'capture-named-input-unavailable',
    'capture-returned-input-mismatch',
    'capture-raw-input-unavailable',
    'capture-context-creation-failed',
];
const MEDIA_ERRORS = [
    'AbortError',
    'NotAllowedError',
    'NotFoundError',
    'NotReadableError',
    'OverconstrainedError',
    'SecurityError',
];
const CAPTURE_READ_FAILURES = [
    'capture-continuity-lost',
    'capture-window-stale',
    'capture-clock-unavailable',
    'capture-clock-stale',
    'capture-message-invalid',
    'capture-window-invalid',
];

class CaptureAdmissionError extends Error {}

export function captureAdmissionFailure(error: unknown): string {
    if (error instanceof CaptureAdmissionError) {
        return error.message;
    }
    return 'capture-admission-interrupted';
}

export function captureReadFailure(error: unknown): string | undefined {
    const firstLine = (error instanceof Error ? error.message : '').split('\n', 1)[0] ?? '';
    const code = firstLine.replace(/^(?:jsHandle\.evaluate(?:Handle)?: )?(?:Error: )?/u, '');
    return CAPTURE_READ_FAILURES.find((failure) => failure === code);
}

function admissionError(stage: 'input' | 'worklet' | 'graph', error: unknown): CaptureAdmissionError {
    // Playwright sends renderer errors across CDP as stack text. Retain only known codes.
    const firstLine = (error instanceof Error ? error.message : '').split('\n', 1)[0] ?? '';
    const detail = firstLine.replace(/^(?:page|jsHandle)\.evaluate(?:Handle)?: /u, '');
    const [name, message] = detail.split(': ', 2);
    if (stage === 'input' && name === 'Error' && message !== undefined && INPUT_FAILURES.includes(message)) {
        return new CaptureAdmissionError(message, { cause: error });
    }
    const reason = MEDIA_ERRORS.find((candidate) => candidate === name);
    const code = reason === undefined ? `capture-${stage}-failed` : `capture-${stage}-${reason}`;
    return new CaptureAdmissionError(code, { cause: error });
}

type BlackHoleInputOptions = {
    device: string;
    allowHiddenDefault?: boolean;
    grandBouleAudition?: true;
    captureLatency?: number;
};

/** Runs in the packaged app renderer. The caller verifies the OS input before the request. */
export async function openBlackHoleMedia({
    device,
    allowHiddenDefault = false,
    grandBouleAudition,
    captureLatency,
}: BlackHoleInputOptions) {
    const runtimeNavigator: { mediaDevices?: MediaDevices } = navigator;
    const media = runtimeNavigator.mediaDevices;
    if (!media) {
        throw new Error('capture-media-devices-unavailable');
    }
    const listInputs = async () => {
        try {
            return (await media.enumerateDevices()).filter((entry) => entry.kind === 'audioinput');
        } catch (error) {
            throw new Error('capture-device-enumeration-failed', { cause: error });
        }
    };
    // Chromium appends this suffix to Core Audio devices with virtual transport.
    const matchesDeviceLabel = (label: string) => label === device || label === `${device} (Virtual)`;
    const findNamed = (inputs: MediaDeviceInfo[]) =>
        inputs.filter((entry) => matchesDeviceLabel(entry.label) && entry.deviceId && entry.deviceId !== 'default');
    function selectDeviceId(inputs: MediaDeviceInfo[]): string {
        const named = findNamed(inputs);
        if (named.length > 1 || (named.length === 0 && (!allowHiddenDefault || inputs.some((entry) => entry.label)))) {
            throw new Error('capture-named-input-unavailable');
        }
        // An isolated runner can use its verified default until Chromium reveals the labels.
        return named[0]?.deviceId ?? 'default';
    }
    async function verifyDefaultAlias(label: string, groupId: string | undefined): Promise<boolean> {
        if (!label || !groupId) {
            return false;
        }
        // Chromium decorates the default label. The group revealed after opening
        // the stream ties that alias to the exact named device in any locale.
        const revealed = await listInputs();
        const devices = findNamed(revealed);
        const alias = revealed.find((entry) => entry.deviceId === 'default');
        return (
            devices.length === 1 &&
            devices[0]?.groupId === groupId &&
            alias?.groupId === groupId &&
            alias.label === label
        );
    }
    async function openSilentAuditionContext(): Promise<AudioContext> {
        // The comparison needs a worklet clock without opening a hardware output stream.
        const options = { latencyHint: 0.04, sinkId: { type: 'none' } } as const;
        const context = new AudioContext(options);
        const sink = 'sinkId' in context ? context.sinkId : undefined;
        if (!sink || typeof sink !== 'object' || !('type' in sink) || sink.type !== 'none') {
            await context.close();
            throw new Error('Silent sink not selected');
        }
        return context;
    }
    const deviceId = selectDeviceId(await listInputs());
    const rawAudio = {
        deviceId: { exact: deviceId },
        echoCancellation: { exact: false },
        noiseSuppression: { exact: false },
        autoGainControl: { exact: false },
    };
    const audio = captureLatency === undefined ? rawAudio : { ...rawAudio, latency: { ideal: captureLatency } };
    const stream = await media.getUserMedia({ audio, video: false });
    try {
        const [track, ...extra] = stream.getAudioTracks();
        const settings = track?.getSettings();
        if (!track || extra.length > 0 || settings?.deviceId !== deviceId) {
            throw new Error('capture-returned-input-mismatch');
        }
        let verifiedInput = matchesDeviceLabel(track.label);
        if (deviceId === 'default') {
            verifiedInput = await verifyDefaultAlias(track.label, settings.groupId);
        }
        if (!verifiedInput) {
            throw new Error('capture-returned-input-mismatch');
        }
        if (
            settings.echoCancellation === true ||
            settings.noiseSuppression === true ||
            settings.autoGainControl === true
        ) {
            throw new Error('capture-raw-input-unavailable');
        }
        let context: AudioContext;
        try {
            // A 40 ms render hint kept Chromium's media FIFO usable during a controlled receiver stall.
            if (grandBouleAudition && captureLatency !== undefined) {
                context = await openSilentAuditionContext();
            } else {
                context = grandBouleAudition ? new AudioContext({ latencyHint: 0.04 }) : new AudioContext();
            }
        } catch (error) {
            throw new Error('capture-context-creation-failed', { cause: error });
        }
        return { stream, context, track, input: device };
    } catch (error) {
        for (const capturedTrack of stream.getTracks()) {
            capturedTrack.stop();
        }
        throw error;
    }
}

export function captureBlackHole(page: Pick<Page, 'evaluateHandle'>, allowHiddenDefault = false) {
    return captureBlackHoleInput(page, { device: BLACKHOLE_INPUT, allowHiddenDefault });
}

export function captureGrandBouleBlackHole(
    page: Pick<Page, 'evaluateHandle'>,
    allowHiddenDefault = false,
    captureLatency?: number
) {
    const options: BlackHoleInputOptions = { device: BLACKHOLE_INPUT, allowHiddenDefault, grandBouleAudition: true };
    if (captureLatency !== undefined) {
        options.captureLatency = captureLatency;
    }
    return captureBlackHoleInput(page, options);
}

/** Isolated receive-only graph. It never connects to any audible destination. */
async function captureBlackHoleInput(page: Pick<Page, 'evaluateHandle'>, options: BlackHoleInputOptions) {
    const media = await page.evaluateHandle(openBlackHoleMedia, options).catch((error: unknown) => {
        throw admissionError('input', error);
    });
    let stage: 'worklet' | 'graph' = 'worklet';
    try {
        await media.evaluate(async (receiver, source) => {
            const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
            try {
                await receiver.context.audioWorklet.addModule(url);
            } finally {
                URL.revokeObjectURL(url);
            }
        }, RECEIVE_WORKLET);
        stage = 'graph';
        return await connectCapture(media);
    } catch (error) {
        const failure = admissionError(stage, error);
        try {
            await media.evaluate(async (receiver) => {
                for (const capturedTrack of receiver.stream.getTracks()) {
                    capturedTrack.stop();
                }
                await receiver.context.close();
            });
        } catch (cleanupError) {
            throw new CaptureAdmissionError(failure.message, {
                cause: new AggregateError([error, cleanupError], 'Capture admission and receiver cleanup failed'),
            });
        }
        throw failure;
    } finally {
        await media.dispose();
    }
}

// A separate renderer evaluation keeps graph connection and bounded receive lifecycle together.
async function connectCapture(media: JSHandle<Awaited<ReturnType<typeof openBlackHoleMedia>>>) {
    return await media.evaluateHandle(async (receiver) => {
        const { context, stream, track } = receiver;
        const source = context.createMediaStreamSource(stream);
        const sink = new AudioWorkletNode(context, 'sourdaw-observer-receive', {
            numberOfInputs: 1,
            numberOfOutputs: 0,
        });
        source.connect(sink);
        await context.resume();
        let busy = false;
        let expired = false;
        const clockAvailable = () => context.state === 'running' && track.readyState === 'live';
        return {
            input: receiver.input,
            frame: () => Math.ceil((context.currentTime * context.sampleRate) / 128) * 128,
            sample: async (start: number, count: number) => {
                if (expired) {
                    throw new Error('capture-clock-stale');
                }
                if (busy || !clockAvailable()) {
                    throw new Error('capture-clock-unavailable');
                }
                if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(count) || count <= 0) {
                    throw new Error('capture-window-invalid');
                }
                busy = true;
                let timer: ReturnType<typeof setTimeout> | undefined;
                try {
                    return await new Promise<{
                        firstFrame: number;
                        endFrame: number;
                        sampleRate: number;
                        values: number[];
                    }>((resolve, reject) => {
                        timer = setTimeout(() => {
                            // A late worklet reply has no request identity. End reads on this graph.
                            expired = true;
                            reject(new Error('capture-clock-stale'));
                        }, 8000);
                        sink.port.onmessage = ({ data }: MessageEvent<unknown>) => {
                            if (!clockAvailable()) {
                                reject(new Error('capture-clock-unavailable'));
                                return;
                            }
                            if (typeof data !== 'object' || data === null) {
                                reject(new Error('capture-message-invalid'));
                                return;
                            }
                            if ('error' in data) {
                                const code =
                                    Reflect.ownKeys(data).length === 1 &&
                                    (data.error === 'capture-continuity-lost' || data.error === 'capture-window-stale')
                                        ? data.error
                                        : 'capture-message-invalid';
                                reject(new Error(code));
                                return;
                            }
                            const { firstFrame, endFrame, sampleRate, values } = data as Record<string, unknown>;
                            if (
                                typeof firstFrame !== 'number' ||
                                !Number.isSafeInteger(firstFrame) ||
                                firstFrame < 0 ||
                                (start !== 0 && firstFrame !== start) ||
                                endFrame !== firstFrame + count ||
                                sampleRate !== context.sampleRate ||
                                !(values instanceof Float32Array) ||
                                values.length !== count ||
                                values.some((value) => !Number.isFinite(value))
                            ) {
                                reject(new Error('capture-message-invalid'));
                                return;
                            }
                            resolve({ firstFrame, endFrame, sampleRate, values: Array.from(values) });
                        };
                        sink.port.postMessage({ start, count });
                    });
                } finally {
                    clearTimeout(timer);
                    sink.port.onmessage = null;
                    busy = false;
                }
            },
            close: async () => {
                for (const capturedTrack of stream.getTracks()) {
                    capturedTrack.stop();
                }
                source.disconnect();
                sink.disconnect();
                await context.close();
            },
        };
    });
}
