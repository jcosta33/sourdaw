import { vi } from 'vitest';

import { RECORDING_RING_CONTROL_BYTES, RECORDING_RING_CONTROL_INTS } from '#/infra/audioWorklet/recordingRingLayout';

import { readRecordingPublication } from '../../../models/RecordingRingProtocol';
import { WAV_HEADER_BYTES } from '../../../models/RecordingWavLimits';

export const BROWSER_VIRTUAL_LOOPBACK_MAX_OFFSET_SAMPLES = 0;
export const MIN_LOOPBACK_CORRELATION = 0.999;

export type StubHardwareClock = {
    readonly sampleRate: number;
    readonly baseLatencySeconds: number;
    readonly outputLatencySeconds: number;
    readonly now: number;
};

export function createStubAudioContext(hardware: StubHardwareClock) {
    return {
        get sampleRate() {
            return hardware.sampleRate;
        },
        state: 'running' as const,
        get baseLatency() {
            return hardware.baseLatencySeconds;
        },
        get outputLatency() {
            return hardware.outputLatencySeconds;
        },
        get currentTime() {
            return hardware.now;
        },
        getOutputTimestamp: () => ({ contextTime: hardware.now, performanceTime: hardware.now * 1000 }),
        createGain: () => ({
            connect: vi.fn(),
            disconnect: vi.fn(),
            gain: {
                value: 1,
                cancelScheduledValues: vi.fn(),
                cancelAndHoldAtTime: vi.fn(),
                setValueAtTime: vi.fn(),
                linearRampToValueAtTime: vi.fn(),
            },
        }),
        createMediaStreamSource: () => ({ connect: vi.fn(), disconnect: vi.fn() }),
        createBuffer: (numberOfChannels: number, length: number, sampleRate: number): AudioBuffer => {
            const pcm = new Float32Array(length);
            return {
                duration: length / sampleRate,
                length,
                sampleRate,
                numberOfChannels,
                getChannelData: () => pcm,
                copyFromChannel: (target, _channel, offset = 0) =>
                    target.set(pcm.subarray(offset, offset + target.length)),
                copyToChannel: (source, _channel, offset = 0) => pcm.set(source, offset),
            };
        },
    };
}

export function createStubOfflineAudioContext(
    sampleRate: number,
    carrier: Float32Array,
    createGain: ReturnType<typeof createStubAudioContext>['createGain']
): OfflineAudioContext {
    return {
        sampleRate,
        currentTime: 0,
        createGain,
        createBufferSource: () => {
            const source = {
                buffer: null as AudioBuffer | null,
                connect: vi.fn(),
                playbackRate: { value: 1 },
                start: (when: number, offset: number, duration: number) => {
                    const destFrame = Math.round(when * sampleRate);
                    const srcFrame = Math.round(offset * sampleRate);
                    const count = Math.round(duration * sampleRate);
                    const pcm = source.buffer?.getChannelData(0);
                    if (!pcm) {
                        throw new Error('Offline source started without PCM buffer');
                    }
                    const copyLen = Math.min(count, pcm.length - srcFrame, carrier.length - destFrame);
                    for (let i = 0; i < copyLen; i++) {
                        carrier[destFrame + i] = (carrier[destFrame + i] ?? 0) + (pcm[srcFrame + i] ?? 0);
                    }
                },
            };
            return source;
        },
    } as unknown as OfflineAudioContext;
}

export class VirtualLoopbackCable {
    private readonly ring: Float32Array;
    private writeIndex: number;
    private readIndex = 0;

    constructor(delayFrames: number) {
        this.ring = new Float32Array(Math.max(1, delayFrames + 1));
        this.writeIndex = delayFrames;
    }

    step(inputSample: number): number {
        const cap = this.ring.length;
        this.ring[this.writeIndex] = inputSample;
        this.writeIndex = (this.writeIndex + 1) % cap;
        const outputSample = this.ring[this.readIndex] ?? 0;
        this.readIndex = (this.readIndex + 1) % cap;
        return outputSample;
    }
}

export function makeClickAndSweep(
    lengthFrames: number,
    clickOffset: number,
    sweepStart: number,
    sweepLen: number,
    sampleRate: number
): Float32Array {
    const signal = new Float32Array(lengthFrames);
    if (clickOffset + 1 < lengthFrames) {
        signal[clickOffset] = 0.85;
        signal[clickOffset + 1] = -0.42;
    }
    if (sweepLen > 1 && sweepStart + sweepLen <= lengthFrames) {
        const f0 = 220;
        const rate = Math.log(4400 / f0) / (sweepLen / sampleRate);
        const denom = sweepLen - 1;
        for (let i = 0; i < sweepLen; i++) {
            const t = i / sampleRate;
            const phase = (2 * Math.PI * f0 * (Math.exp(rate * t) - 1)) / rate;
            const hann = 0.5 * (1 - Math.cos((2 * Math.PI * i) / denom));
            signal[sweepStart + i] = (signal[sweepStart + i] ?? 0) + 0.65 * hann * Math.sin(phase);
        }
    }
    return signal;
}

export function measureBrowserOffset(
    rendered: Float32Array,
    reference: Float32Array,
    maxSearchLag: number
): { offsetSamples: number; correlation: number } {
    let totalRefEnergy = 0;
    for (let i = 0; i < reference.length; i++) {
        const sample = reference[i] ?? 0;
        totalRefEnergy += sample * sample;
    }
    let bestLag = 0;
    let bestCorr = Number.NEGATIVE_INFINITY;
    for (let lag = -maxSearchLag; lag <= maxSearchLag; lag++) {
        let num = 0;
        let denC = 0;
        let denR = 0;
        for (let n = 0; n < rendered.length; n++) {
            const m = n - lag;
            if (m >= 0 && m < reference.length) {
                const c = rendered[n] ?? 0;
                const r = reference[m] ?? 0;
                num += c * r;
                denC += c * c;
                denR += r * r;
            }
        }
        const corr = denC > 0 && denR >= 0.25 * totalRefEnergy ? num / Math.sqrt(denC * denR) : 0;
        if (corr > bestCorr) {
            bestCorr = corr;
            bestLag = lag;
        }
    }
    return { offsetSamples: bestLag, correlation: bestCorr };
}

export function assertBrowserLoopbackAligned(
    label: string,
    rendered: Float32Array,
    reference: Float32Array,
    maxSearchLag: number
): { offsetSamples: number; correlation: number } {
    if (rendered.length !== reference.length) {
        throw new Error(`${label}: length mismatch (rendered=${rendered.length}, reference=${reference.length})`);
    }
    const result = measureBrowserOffset(rendered, reference, maxSearchLag);
    if (
        Math.abs(result.offsetSamples) > BROWSER_VIRTUAL_LOOPBACK_MAX_OFFSET_SAMPLES ||
        result.correlation < MIN_LOOPBACK_CORRELATION
    ) {
        throw new Error(
            `${label}: expected 0-sample alignment, got offset=${result.offsetSamples} ` +
                `(corr=${result.correlation.toFixed(6)})`
        );
    }
    return result;
}

export function encodeWavFromSab(sab: SharedArrayBuffer, sampleRate: number): ArrayBuffer {
    const pub = readRecordingPublication(new Int32Array(sab, 0, RECORDING_RING_CONTROL_INTS));
    if (pub.status !== 'stable') {
        throw new Error('Processor did not publish a stable capture');
    }
    const pcm = new Float32Array(sab, RECORDING_RING_CONTROL_BYTES, pub.sampleCount);
    const wav = new ArrayBuffer(WAV_HEADER_BYTES + pcm.byteLength);
    const view = new DataView(wav, 0, WAV_HEADER_BYTES);
    view.setUint32(0, 0x52494646, false);
    view.setUint32(4, WAV_HEADER_BYTES - 8 + pcm.byteLength, true);
    view.setUint32(8, 0x57415645, false);
    view.setUint32(12, 0x666d7420, false);
    view.setUint32(16, 18, true);
    view.setUint16(20, 3, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 4, true);
    view.setUint16(32, 4, true);
    view.setUint16(34, 32, true);
    view.setUint16(36, 0, true);
    view.setUint32(38, 0x66616374, false);
    view.setUint32(42, 4, true);
    view.setUint32(46, pub.sampleCount, true);
    view.setUint32(50, 0x64617461, false);
    view.setUint32(54, pcm.byteLength, true);
    new Uint8Array(wav, WAV_HEADER_BYTES).set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
    return wav;
}

export function installRecordingEnvironmentStubs(options: {
    getSampleRate: () => number;
    recordingBackings: Map<string, ArrayBuffer>;
    setProcessor: (processor: {
        port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: (message: unknown) => void };
        process(inputs: Float32Array[][]): boolean;
    }) => void;
    onSchedulerWorker: (worker: {
        onmessage: ((event: { data: unknown }) => void) | null;
        generation: number;
        sequence: number;
    }) => void;
    onReadyWorker: (worker: { onmessage: ((event: { data: unknown }) => void) | null }) => void;
    readPublication: (sab: SharedArrayBuffer) => {
        status: string;
        sampleCount: number;
        sampleZeroContextFrame: number | null;
    };
}): (
    ctor: new () => {
        port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: (message: unknown) => void };
        process(inputs: Float32Array[][]): boolean;
    }
) => void {
    Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: {
            getUserMedia: vi.fn().mockResolvedValue({
                getTracks: () => [{ stop: vi.fn() }],
                getAudioTracks: () => [{ getSettings: () => ({ channelCount: 1 }) }],
            }),
        },
    });
    Object.defineProperty(navigator, 'storage', {
        configurable: true,
        value: {
            getDirectory: async () => ({
                getFileHandle: async (name: string) => ({
                    getFile: async () => {
                        const backing = options.recordingBackings.get(name);
                        if (!backing) {
                            throw new Error(`Missing backing ${name}`);
                        }
                        return {
                            size: backing.byteLength,
                            slice: (start: number, end: number) => ({
                                arrayBuffer: async () => backing.slice(start, end),
                            }),
                        };
                    },
                }),
                removeEntry: async (name: string) => options.recordingBackings.delete(name),
            }),
        },
    });
    vi.stubGlobal(
        'AudioWorkletProcessor',
        class {
            port = { onmessage: null, postMessage: vi.fn() };
        }
    );
    let processorCtor:
        | (new () => {
              port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: (message: unknown) => void };
              process(inputs: Float32Array[][]): boolean;
          })
        | undefined;
    vi.stubGlobal('registerProcessor', (_name: string, ctor: NonNullable<typeof processorCtor>) => {
        processorCtor = ctor;
    });
    vi.stubGlobal('currentFrame', 0);

    return (loadedCtor) => {
        processorCtor = loadedCtor;
        options.setProcessor(new loadedCtor());
        vi.stubGlobal(
            'AudioWorkletNode',
            class {
                private readonly owned = new processorCtor!();
                port = {
                    onmessage: null as ((event: { data: unknown }) => void) | null,
                    postMessage: (data: unknown) => this.owned.port.onmessage?.({ data }),
                };
                connect = vi.fn();
                disconnect = vi.fn();
                constructor() {
                    options.setProcessor(this.owned);
                    this.owned.port.postMessage = (data) => this.port.onmessage?.({ data });
                }
            }
        );
        vi.stubGlobal(
            'Worker',
            class {
                onmessage: ((event: { data: unknown }) => void) | null = null;
                sab: SharedArrayBuffer | null = null;
                tempFile: string | null = null;
                generation = 0;
                sequence = 0;
                terminate = vi.fn();
                addEventListener = vi.fn();
                removeEventListener = vi.fn();
                postMessage(data: { type: string; sab?: SharedArrayBuffer; generation?: number; tempFile?: string }) {
                    if (data.type === 'start' && data.generation !== undefined) {
                        this.generation = data.generation;
                        options.onSchedulerWorker(this);
                    }
                    if (data.type === 'init' && data.sab) {
                        this.sab = data.sab;
                        this.tempFile = data.tempFile ?? null;
                        options.onReadyWorker(this);
                    }
                    if (data.type === 'stop' && this.sab && this.tempFile) {
                        const pub = options.readPublication(this.sab);
                        options.recordingBackings.set(
                            this.tempFile,
                            encodeWavFromSab(this.sab, options.getSampleRate())
                        );
                        this.onmessage?.({
                            data: {
                                type: 'finalized',
                                channelCount: 1,
                                frameCount: pub.sampleCount,
                                sampleZeroContextFrame: pub.sampleZeroContextFrame,
                                sampleRate: options.getSampleRate(),
                            },
                        });
                    }
                }
            }
        );
    };
}
