import { expect } from './e2eTest';
import { FIXTURE_INPUT_LATENCY_SECONDS, type MarkerInputWindow } from './loopStationAudioFixture';

import type { Page } from '@playwright/test';

type CaptureProbe = {
    node: AudioWorkletNode;
    stops: (number | undefined)[];
    stoppedSamples: number | null;
    read: () => { start: number; samples: number } | null;
};

type FinalizedTake = { start: number; rate: number; channels: number; frames: number };
type Launch = { frame: number; frames: number; channels: number; offset: number };
type Tap = { pcm: Float32Array; stamps: Int32Array };
type FixedPassWindow = Window & {
    __fixedCapture?: { captures: CaptureProbe[]; finalized: FinalizedTake | null };
    __fixedReplay?: { tap: Tap; launches: Launch[]; offset: number };
};

export async function attachFixedCaptureProbe(page: Page): Promise<void> {
    await page.evaluate(async () => {
        const {
            readRecordingPublication,
        }: typeof import('../../src/modules/AudioEngine/models/RecordingRingProtocol') =
            await import('/src/modules/AudioEngine/models/RecordingRingProtocol.ts');
        const layout: typeof import('../../src/infra/audioWorklet/recordingRingLayout') =
            await import('/src/infra/audioWorklet/recordingRingLayout.ts');
        const controlInts: number = layout.RECORDING_RING_CONTROL_INTS;
        if (!Number.isInteger(controlInts) || controlInts <= 0) {
            throw new Error(
                `Fixed first-pass witness needs a positive integer RECORDING_RING_CONTROL_INTS, received ${String(controlInts)}`
            );
        }
        const captures: CaptureProbe[] = [];
        (window as FixedPassWindow).__fixedCapture = { captures, finalized: null };
        const RealNode = window.AudioWorkletNode;
        window.AudioWorkletNode = class extends RealNode {
            constructor(context: BaseAudioContext, name: string, options?: AudioWorkletNodeOptions) {
                super(context, name, options);
                if (name !== 'recording-processor') {
                    return;
                }
                let control: Int32Array | undefined;
                const capture: CaptureProbe = {
                    node: this,
                    stops: [],
                    stoppedSamples: null,
                    read: () => {
                        if (!control) {
                            return null;
                        }
                        const result = readRecordingPublication(control);
                        if (result.status !== 'stable' || result.sampleZeroContextFrame === null) {
                            return null;
                        }
                        return { start: result.sampleZeroContextFrame, samples: result.sampleCount };
                    },
                };
                captures.push(capture);
                this.port.addEventListener(
                    'message',
                    ({ data }: MessageEvent<{ type: string; publishedSampleCount?: number }>) => {
                        if (data.type === 'stopped') {
                            capture.stoppedSamples = data.publishedSampleCount ?? null;
                        }
                    }
                );
                this.port.postMessage = new Proxy(this.port.postMessage, {
                    apply(method, receiver, args) {
                        const message = args[0] as { type: string; sab?: unknown; endFrame?: number };
                        if (message.type === 'init' && message.sab instanceof SharedArrayBuffer) {
                            control = new Int32Array(message.sab, 0, controlInts);
                        }
                        if (message.type === 'stop') {
                            capture.stops.push(message.endFrame);
                        }
                        Reflect.apply(method, receiver, args);
                    },
                });
            }
        };
    });

    await page.evaluate(() => {
        const witness = (window as FixedPassWindow).__fixedCapture;
        if (!witness) {
            throw new Error('The test capture observer is unavailable');
        }
        const capture = witness;
        const RealWorker = window.Worker;
        window.Worker = class extends RealWorker {
            constructor(url: string | URL, options?: WorkerOptions) {
                super(url, options);
                if (!String(url).includes('recordingWorker')) {
                    return;
                }
                this.addEventListener(
                    'message',
                    ({
                        data,
                    }: MessageEvent<{
                        type: string;
                        sampleZeroContextFrame: number;
                        sampleRate: number;
                        channelCount: number;
                        frameCount: number;
                    }>) => {
                        if (data.type === 'finalized') {
                            capture.finalized = {
                                start: data.sampleZeroContextFrame,
                                rate: data.sampleRate,
                                channels: data.channelCount,
                                frames: data.frameCount,
                            };
                        }
                    }
                );
            }
        };
    });
}

const outputTapProcessor = `
    class FixedFirstPassTap extends AudioWorkletProcessor {
        constructor({ processorOptions }) {
            super();
            this.tap = processorOptions.tap;
            this.clock = createWorkletFrameClock();
        }

        process(inputs, [[silence]]) {
            const observedFrame = currentFrame;
            const blockStart = advanceWorkletFrameClock(this.clock, observedFrame, silence.length);
            const { pcm, stamps } = this.tap;
            const capacity = stamps.length - 1;
            for (let index = 0; index < silence.length; index++) {
                const frame = blockStart + index;
                const slot = frame % capacity;
                for (let input = 0; input < 3; input++) {
                    pcm[slot * 6 + input * 2] = inputs[input]?.[0]?.[index] ?? 0;
                    pcm[slot * 6 + input * 2 + 1] = inputs[input]?.[1]?.[index] ?? 0;
                }
                stamps[slot + 1] = frame + 1;
            }
            Atomics.store(stamps, 0, blockStart + silence.length);
            return true;
        }
    }
    registerProcessor('fixed-first-pass-tap', FixedFirstPassTap);
`;

export async function attachFixedOutputProbe(page: Page, trackId: string): Promise<void> {
    await page.evaluate(
        async ({ id, processor, inputLatency }) => {
            const { getAudioContext, getCompensationDelay }: typeof import('../../src/modules/AudioEngine/useCases') =
                await import('/src/modules/AudioEngine/useCases/index.ts');
            const { Container }: typeof import('../../src/infra/di/Container') =
                await import('/src/infra/di/Container.ts');
            const {
                AudioEngineInternalsToken,
            }: typeof import('../../src/modules/AudioEngine/repositories/createWebAudioEngine') =
                await import('/src/modules/AudioEngine/repositories/createWebAudioEngine.ts');
            const audioEngineInternals = Container.get(AudioEngineInternalsToken);
            const context = getAudioContext();
            const rate = context.sampleRate;
            const capacity = Math.ceil(rate * 24);
            const tap = {
                pcm: new Float32Array(new SharedArrayBuffer(capacity * 6 * Float32Array.BYTES_PER_ELEMENT)),
                stamps: new Int32Array(new SharedArrayBuffer((capacity + 1) * Int32Array.BYTES_PER_ELEMENT)),
            };
            const frameClockUrl = new URL('/src/infra/audioWorklet/workletFrameClock.ts', location.href).href;
            const source = `import { advanceWorkletFrameClock, createWorkletFrameClock } from ${JSON.stringify(frameClockUrl)};\n${processor}`;
            const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
            try {
                await context.audioWorklet.addModule(url);
            } finally {
                URL.revokeObjectURL(url);
            }
            const view = window as FixedPassWindow;
            const capture = view.__fixedCapture;
            const reference = (window as MarkerInputWindow).__loopStationMarkerInput;
            if (!capture || !reference) {
                throw new Error('Missing the independent recorder or marker source');
            }
            const node = new AudioWorkletNode(context, 'fixed-first-pass-tap', {
                numberOfInputs: 3,
                numberOfOutputs: 1,
                outputChannelCount: [1],
                channelCount: 2,
                channelCountMode: 'explicit',
                processorOptions: { tap },
            });
            const silentPull = context.createGain();
            silentPull.gain.value = 0;
            node.connect(silentPull).connect(context.destination);
            audioEngineInternals.monitorDimNode.connect(node, 0, 0);
            reference.signal.connect(node, 0, 2);
            MediaStreamAudioSourceNode.prototype.connect = new Proxy(AudioNode.prototype.connect, {
                apply(connect, source: MediaStreamAudioSourceNode, args) {
                    const result: unknown = Reflect.apply(connect, source, args);
                    if (capture.captures.some(({ node: inlet }) => inlet === args[0])) {
                        Reflect.apply(connect, source, [node, 0, 1]);
                    }
                    return result;
                },
            });
            const launches: Launch[] = [];
            const start = AudioBufferSourceNode.prototype.start;
            AudioBufferSourceNode.prototype.start = function (...args): void {
                const [when, offset] = args;
                if (this.loop && this.buffer && when !== undefined) {
                    launches.push({
                        frame: Math.round(when * rate),
                        frames: this.buffer.length,
                        channels: this.buffer.numberOfChannels,
                        offset: offset ?? 0,
                    });
                }
                start.apply(this, args);
            };
            const offset = Math.round(
                (inputLatency + context.baseLatency + context.outputLatency + getCompensationDelay(id)) * rate
            );
            view.__fixedReplay = { tap, launches, offset };
        },
        { id: trackId, processor: outputTapProcessor, inputLatency: FIXTURE_INPUT_LATENCY_SECONDS }
    );
}

export async function readFixedCapture(page: Page) {
    return page.evaluate(() => {
        const witness = (window as FixedPassWindow).__fixedCapture;
        const capture = witness?.captures.at(0);
        return {
            publication: capture?.read() ?? null,
            stops: capture?.stops ?? [],
            stoppedSamples: capture?.stoppedSamples ?? null,
            finalized: witness?.finalized ?? null,
        };
    });
}

export async function readFixedReplay(
    page: Page,
    expected: { start: number; end: number; period: number; rate: number }
) {
    await expect
        .poll(
            () =>
                page.evaluate(
                    ({ end, period }) => {
                        const witness = (window as FixedPassWindow).__fixedReplay;
                        const launch = witness?.launches.at(0);
                        if (!witness || !launch) {
                            return false;
                        }
                        const firstFullPassStart = end + Math.ceil((launch.frame - end) / period) * period;
                        return Atomics.load(witness.tap.stamps, 0) >= firstFullPassStart + 2 * period;
                    },
                    { end: expected.end, period: expected.period }
                ),
            { timeout: 16_000 }
        )
        .toBe(true);

    return page.evaluate(({ start, end, period, rate }) => {
        const witness = (window as FixedPassWindow).__fixedReplay;
        const launch = witness?.launches.at(0);
        if (!witness || !launch) {
            throw new Error('Missing the browser playback launch');
        }
        const { pcm, stamps } = witness.tap;
        const frontier = Atomics.load(stamps, 0);
        const capacity = stamps.length - 1;

        function scan(channel: 0 | 2 | 4, from: number, until: number) {
            if (until > frontier || from < frontier - capacity) {
                throw new Error('Requested PCM lies outside the output worklet observation window');
            }
            const spans: { from: number; until: number; left: number; right: number }[] = [];
            let span: (typeof spans)[number] | undefined;
            for (let frame = from; frame < until; frame++) {
                const slot = frame % capacity;
                const index = slot * 6 + channel;
                const left = pcm.at(index);
                const right = pcm.at(index + 1);
                if (stamps[slot + 1] !== frame + 1 || left === undefined || right === undefined) {
                    throw new Error(`Missing stereo PCM at render frame ${frame}`);
                }
                if (Math.abs(left) < 0.001 && Math.abs(right) < 0.001) {
                    span = undefined;
                    continue;
                }
                if (span?.until !== frame) {
                    span = { from: frame, until: frame, left, right };
                    spans.push(span);
                }
                span.until = frame + 1;
            }
            return spans;
        }

        const firstFullPassStart = end + Math.ceil((launch.frame - end) / period) * period;

        return {
            launch,
            firstFullPassStart,
            launchCount: witness.launches.length,
            offset: witness.offset,
            input: scan(2, start - rate, end),
            reference: scan(4, start - rate, end + rate),
            output: scan(0, firstFullPassStart, firstFullPassStart + 2 * period),
        };
    }, expected);
}
