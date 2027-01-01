import { getHeads } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { configureOfflineRenderProjections } from '#/app/configureOfflineRenderProjections';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    cacheAudioBuffer,
    captureOfflineRenderInput,
    clearCachedAudioBuffers,
    configureAudioDeviceRuntimeSink,
    getAudioContext,
    renderOfflineInput,
} from '#/modules/AudioEngine/useCases';
import { automationStore, type AutomationLane } from '#/modules/Automation/stores';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, resetActionReplayAuthority, setActionHistoryMetadataPort } from '#/modules/Command/useCases';
import {
    clearActionHistory,
    createCrdtDoc,
    getCrdtDoc,
    markActionHistoryEntryReverted,
    mutateCrdtDoc,
    projectCrdtToStores,
    recordActionHistoryEntry,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { setMidiStoreState } from '#/modules/MIDI/useCases';
import {
    arrangementStore,
    defaultArrangementId,
    defaultProjectStoreState,
    projectStore,
} from '#/modules/Project/stores';
import { sidechainStore } from '#/modules/Routing/stores';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { setActiveYeastDevice, yeastStore, type YeastProcessorInfo } from '#/modules/Yeast/stores';
import { FADER_MAX_GAIN } from '#/utils/audioLevelLaw';
import { setNotificationEventBus } from '#/utils/Notification/notificationEventBus';

import { createTrack, type Clip, type Device, type Track } from '../../../models/Track';
import { adjustmentLayerStore, type AdjustmentLayer } from '../../../stores/adjustmentLayer';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { setArrangementEventBus } from '../../arrangementEventBus';
import { getArrangementHandlers } from '../../getArrangementHandlers';
import { bounceSelection } from '../bounceSelection';

const TEMPO_BPM = 60;
const QUANTUM_FRAMES = 128;
const SELECTION_START_BEAT = 0;
const SELECTION_END_BEAT = 4;

function activeSampleRate(): number {
    return getAudioContext().sampleRate;
}

type StereoBlock = { left: Float32Array; right: Float32Array };
type ScheduledKind = 'step' | 'linear' | 'exponential' | 'target';
type ScheduledWrite = {
    kind: ScheduledKind;
    time: number;
    target: number;
    timeConstant: number;
    sequence: number;
};

class HarnessAudioBuffer implements AudioBuffer {
    readonly length: number;
    readonly numberOfChannels: number;
    readonly sampleRate: number;
    readonly duration: number;
    private readonly channels: Float32Array<ArrayBuffer>[];

    constructor(options: { length: number; numberOfChannels?: number; sampleRate: number }) {
        this.length = options.length;
        this.numberOfChannels = options.numberOfChannels ?? 1;
        this.sampleRate = options.sampleRate;
        this.duration = options.length / options.sampleRate;
        this.channels = Array.from({ length: this.numberOfChannels }, () => new Float32Array(options.length));
    }

    getChannelData(channel: number): Float32Array<ArrayBuffer> {
        const data = this.channels[channel];
        if (!data) {
            throw new Error(`Channel ${channel} out of range`);
        }
        return data;
    }

    copyFromChannel(destination: Float32Array<ArrayBuffer>, channelNumber: number, bufferOffset = 0): void {
        const source = this.getChannelData(channelNumber);
        destination.set(source.subarray(bufferOffset, bufferOffset + destination.length));
    }

    copyToChannel(source: Float32Array<ArrayBuffer>, channelNumber: number, bufferOffset = 0): void {
        const target = this.getChannelData(channelNumber);
        target.set(source, bufferOffset);
    }
}

class HarnessAudioParam {
    private baseValue: number;
    private readonly writes: ScheduledWrite[] = [];
    private sortedWrites: ScheduledWrite[] | null = null;
    private sequence = 0;

    constructor(initialValue: number) {
        this.baseValue = initialValue;
    }

    get value(): number {
        return this.baseValue;
    }

    set value(next: number) {
        this.baseValue = next;
    }

    setValueAtTime(target: number, time: number): this {
        this.record('step', target, time, 0);
        return this;
    }

    linearRampToValueAtTime(target: number, time: number): this {
        this.record('linear', target, time, 0);
        return this;
    }

    exponentialRampToValueAtTime(target: number, time: number): this {
        this.record('exponential', target, time, 0);
        return this;
    }

    setTargetAtTime(target: number, time: number, timeConstant: number): this {
        this.record('target', target, time, timeConstant);
        return this;
    }

    cancelScheduledValues(time: number): this {
        for (let index = this.writes.length - 1; index >= 0; index -= 1) {
            if (this.writes[index]!.time >= time) {
                this.writes.splice(index, 1);
            }
        }
        this.sortedWrites = null;
        return this;
    }

    setValueCurveAtTime(curve: Float32Array, time: number, _duration: number): this {
        const last = curve.at(-1);
        if (last !== undefined) {
            this.record('step', last, time, 0);
        }
        return this;
    }

    sample(time: number): number {
        if (this.writes.length === 0) {
            return this.baseValue;
        }
        let current = this.baseValue;
        let cursor = 0;
        let approach: { from: number; target: number; timeConstant: number; startTime: number } | null = null;

        const valueAt = (at: number): number => {
            if (!approach) {
                return current;
            }
            if (approach.timeConstant <= 0) {
                return approach.target;
            }
            return (
                approach.target +
                (approach.from - approach.target) * Math.exp(-(at - approach.startTime) / approach.timeConstant)
            );
        };

        for (const event of this.sorted()) {
            if (event.time > time) {
                if (event.kind === 'linear' || event.kind === 'exponential') {
                    const span = event.time - cursor;
                    const fraction = span > 0 ? Math.min(1, Math.max(0, (time - cursor) / span)) : 1;
                    const from = valueAt(cursor);
                    if (event.kind === 'linear' || from === 0 || event.target === 0 || from * event.target < 0) {
                        return from + (event.target - from) * fraction;
                    }
                    return from * (event.target / from) ** fraction;
                }
                return valueAt(time);
            }
            const at = valueAt(event.time);
            if (event.kind === 'target') {
                approach = { from: at, target: event.target, timeConstant: event.timeConstant, startTime: event.time };
            } else {
                approach = null;
                current = event.target;
            }
            cursor = event.time;
        }
        return valueAt(time);
    }

    private sorted(): ScheduledWrite[] {
        this.sortedWrites ??= this.writes.toSorted(
            (left, right) => left.time - right.time || left.sequence - right.sequence
        );
        return this.sortedWrites;
    }

    private record(kind: ScheduledKind, target: number, time: number, timeConstant: number): void {
        this.writes.push({ kind, time, target, timeConstant, sequence: this.sequence++ });
        this.sortedWrites = null;
    }
}

class HarnessAudioNode {
    numberOfInputs = 1;
    numberOfOutputs = 1;
    channelCount = 2;
    channelCountMode: 'max' | 'clamped-max' | 'explicit' = 'max';
    channelInterpretation: 'speakers' | 'discrete' = 'speakers';
    outputChannels = 2;
    readonly inputs: HarnessAudioNode[] = [];
    readonly outputs: HarnessAudioNode[] = [];
    protected readonly out: StereoBlock = {
        left: new Float32Array(QUANTUM_FRAMES),
        right: new Float32Array(QUANTUM_FRAMES),
    };
    protected renderedQuantum = -1;

    connect(destination: unknown, _outputIndex = 0, _inputIndex = 0): unknown {
        if (destination instanceof HarnessAudioNode) {
            destination.inputs.push(this);
            this.outputs.push(destination);
        }
        return destination;
    }

    disconnect(destination?: unknown): void {
        const targets = destination instanceof HarnessAudioNode ? [destination] : [...this.outputs];
        for (const target of targets) {
            const inIndex = target.inputs.indexOf(this);
            if (inIndex >= 0) {
                target.inputs.splice(inIndex, 1);
            }
            const outIndex = this.outputs.indexOf(target);
            if (outIndex >= 0) {
                this.outputs.splice(outIndex, 1);
            }
        }
    }

    render(quantum: number): StereoBlock {
        if (this.renderedQuantum === quantum) {
            return this.out;
        }
        this.renderedQuantum = quantum;
        this.out.left.fill(0);
        this.out.right.fill(0);
        const upstream = this.inputs.map((source) => ({
            block: source.render(quantum),
            channels: source.outputChannels,
        }));
        if (this.numberOfInputs > 0) {
            this.outputChannels = this.computeChannels(upstream.map((entry) => entry.channels));
        }
        const mixToMono = this.outputChannels === 1;
        for (const { block, channels } of upstream) {
            for (let index = 0; index < QUANTUM_FRAMES; index += 1) {
                if (mixToMono) {
                    const sample = channels === 1 ? block.left[index]! : (block.left[index]! + block.right[index]!) / 2;
                    this.out.left[index] = this.out.left[index]! + sample;
                    continue;
                }
                this.out.left[index] = this.out.left[index]! + block.left[index]!;
                this.out.right[index] = this.out.right[index]! + block.right[index]!;
            }
        }
        if (mixToMono) {
            this.out.right.set(this.out.left);
        }
        this.transform();
        return this.out;
    }

    private computeChannels(connected: number[]): number {
        if (this.channelCountMode === 'explicit') {
            return Math.min(2, this.channelCount);
        }
        const widest = connected.length === 0 ? 1 : Math.max(...connected);
        return this.channelCountMode === 'clamped-max' ? Math.min(widest, this.channelCount) : widest;
    }

    protected transform(): void {}
}

class HarnessGainNode extends HarnessAudioNode {
    constructor(
        readonly gain: HarnessAudioParam,
        private readonly sampleRate: number
    ) {
        super();
    }

    protected override transform(): void {
        const startFrame = this.renderedQuantum * QUANTUM_FRAMES;
        for (let index = 0; index < QUANTUM_FRAMES; index += 1) {
            const level = this.gain.sample((startFrame + index) / this.sampleRate);
            if (level === 1) {
                continue;
            }
            this.out.left[index] = this.out.left[index]! * level;
            this.out.right[index] = this.out.right[index]! * level;
        }
    }
}

class HarnessStereoPannerNode extends HarnessAudioNode {
    constructor(
        readonly pan: HarnessAudioParam,
        private readonly sampleRate: number
    ) {
        super();
        this.channelCountMode = 'clamped-max';
    }

    protected override transform(): void {
        const startFrame = this.renderedQuantum * QUANTUM_FRAMES;
        const monoInput = this.outputChannels === 1;
        this.outputChannels = 2;
        for (let index = 0; index < QUANTUM_FRAMES; index += 1) {
            const position = Math.max(-1, Math.min(1, this.pan.sample((startFrame + index) / this.sampleRate)));
            if (monoInput) {
                const x = (position + 1) / 2;
                const sample = this.out.left[index]!;
                this.out.left[index] = sample * Math.cos((x * Math.PI) / 2);
                this.out.right[index] = sample * Math.sin((x * Math.PI) / 2);
                continue;
            }
            const x = position <= 0 ? position + 1 : position;
            const gainLeft = Math.cos((x * Math.PI) / 2);
            const gainRight = Math.sin((x * Math.PI) / 2);
            const left = this.out.left[index]!;
            const right = this.out.right[index]!;
            if (position <= 0) {
                this.out.left[index] = left + right * gainLeft;
                this.out.right[index] = right * gainRight;
            } else {
                this.out.left[index] = left * gainLeft;
                this.out.right[index] = right + left * gainRight;
            }
        }
    }
}

class HarnessDelayNode extends HarnessAudioNode {
    private readonly ringLeft: Float32Array;
    private readonly ringRight: Float32Array;
    private writeIndex = 0;

    constructor(
        readonly delayTime: HarnessAudioParam,
        private readonly sampleRate: number,
        maxDelayTime: number
    ) {
        super();
        const ringLength = Math.max(QUANTUM_FRAMES, Math.ceil(Math.max(1, maxDelayTime) * sampleRate) + QUANTUM_FRAMES);
        this.ringLeft = new Float32Array(ringLength);
        this.ringRight = new Float32Array(ringLength);
    }

    protected override transform(): void {
        const startFrame = this.renderedQuantum * QUANTUM_FRAMES;
        const ringLength = this.ringLeft.length;
        for (let index = 0; index < QUANTUM_FRAMES; index += 1) {
            const delaySeconds = this.delayTime.sample((startFrame + index) / this.sampleRate);
            const delayFrames = Math.max(0, Math.min(ringLength - 1, Math.round(delaySeconds * this.sampleRate)));
            this.ringLeft[this.writeIndex] = this.out.left[index]!;
            this.ringRight[this.writeIndex] = this.out.right[index]!;
            const readIndex = (this.writeIndex - delayFrames + ringLength) % ringLength;
            this.out.left[index] = this.ringLeft[readIndex]!;
            this.out.right[index] = this.ringRight[readIndex]!;
            this.writeIndex = (this.writeIndex + 1) % ringLength;
        }
    }
}

class HarnessDynamicsCompressorNode extends HarnessAudioNode {
    readonly reduction = 0;
    private readonly ringLeft: Float32Array;
    private readonly ringRight: Float32Array;
    private writeIndex = 0;

    constructor(
        readonly context: unknown,
        readonly threshold: HarnessAudioParam,
        readonly knee: HarnessAudioParam,
        readonly ratio: HarnessAudioParam,
        readonly attack: HarnessAudioParam,
        readonly release: HarnessAudioParam,
        sampleRate: number
    ) {
        super();
        const lookaheadFrames = Math.max(1, Math.round(0.006 * sampleRate));
        this.ringLeft = new Float32Array(lookaheadFrames);
        this.ringRight = new Float32Array(lookaheadFrames);
    }

    protected override transform(): void {
        const ringLength = this.ringLeft.length;
        const compress = (sample: number): number =>
            Math.abs(sample) > 0.5 ? Math.sign(sample) * (0.5 + (Math.abs(sample) - 0.5) * 0.5) : sample;
        for (let index = 0; index < QUANTUM_FRAMES; index += 1) {
            const nextLeft = compress(this.out.left[index]!);
            const nextRight = compress(this.out.right[index]!);
            this.out.left[index] = this.ringLeft[this.writeIndex]!;
            this.out.right[index] = this.ringRight[this.writeIndex]!;
            this.ringLeft[this.writeIndex] = nextLeft;
            this.ringRight[this.writeIndex] = nextRight;
            this.writeIndex = (this.writeIndex + 1) % ringLength;
        }
    }
}

class HarnessAudioBufferSourceNode extends HarnessAudioNode {
    override numberOfInputs = 0;
    buffer: HarnessAudioBuffer | null = null;
    readonly detune: HarnessAudioParam;
    loop = false;
    loopStart = 0;
    loopEnd = 0;
    onended: (() => void) | null = null;
    private startFrame: number | null = null;
    private offsetSeconds = 0;
    private durationSourceSeconds = Infinity;
    private stopFrame = Infinity;

    constructor(
        readonly playbackRate: HarnessAudioParam,
        detune: HarnessAudioParam,
        private readonly sampleRate: number
    ) {
        super();
        this.detune = detune;
    }

    start(when = 0, offset = 0, duration?: number): void {
        this.startFrame = Math.round(when * this.sampleRate);
        this.offsetSeconds = offset;
        this.durationSourceSeconds = duration ?? Infinity;
    }

    stop(when = 0): void {
        this.stopFrame = Math.min(this.stopFrame, Math.max(this.startFrame ?? 0, Math.round(when * this.sampleRate)));
    }

    protected override transform(): void {
        const { buffer, startFrame } = this;
        if (!buffer) {
            return;
        }
        this.outputChannels = Math.min(2, buffer.numberOfChannels);
        if (startFrame === null) {
            return;
        }
        const rate = this.playbackRate.value * (buffer.sampleRate / this.sampleRate);
        const offsetFrames = this.offsetSeconds * buffer.sampleRate;
        const durationSourceFrames = this.durationSourceSeconds * buffer.sampleRate;
        const left = buffer.getChannelData(0);
        const right = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : left;
        const blockStart = this.renderedQuantum * QUANTUM_FRAMES;
        for (let index = 0; index < QUANTUM_FRAMES; index += 1) {
            const frame = blockStart + index;
            const elapsed = frame - startFrame;
            if (elapsed < 0 || frame >= this.stopFrame) {
                continue;
            }
            const consumed = elapsed * rate;
            if (consumed >= durationSourceFrames) {
                continue;
            }
            const position = offsetFrames + consumed;
            const lower = Math.floor(position);
            if (lower < 0 || lower >= buffer.length) {
                continue;
            }
            const upper = Math.min(buffer.length - 1, lower + 1);
            const fraction = position - lower;
            this.out.left[index] = left[lower]! + fraction * (left[upper]! - left[lower]!);
            this.out.right[index] = right[lower]! + fraction * (right[upper]! - right[lower]!);
        }
    }
}

class HarnessOscillatorNode extends HarnessAudioNode {
    override numberOfInputs = 0;
    override outputChannels = 1;
    type = 'sine';
    onended: (() => void) | null = null;
    private startFrame: number | null = null;
    private stopFrame = Infinity;
    private phase = 0;

    constructor(
        readonly frequency: HarnessAudioParam,
        readonly detune: HarnessAudioParam,
        private readonly sampleRate: number
    ) {
        super();
    }

    start(when = 0): void {
        this.startFrame = Math.round(when * this.sampleRate);
    }

    stop(when = Infinity): void {
        this.stopFrame = Math.min(this.stopFrame, Math.round(when * this.sampleRate));
    }

    protected override transform(): void {
        if (this.startFrame === null) {
            return;
        }
        const blockStart = this.renderedQuantum * QUANTUM_FRAMES;
        for (let index = 0; index < QUANTUM_FRAMES; index += 1) {
            const frame = blockStart + index;
            if (frame < this.startFrame || frame >= this.stopFrame) {
                continue;
            }
            const time = frame / this.sampleRate;
            const frequency = this.frequency.sample(time) * 2 ** (this.detune.sample(time) / 1200);
            const sample = Math.sin(this.phase);
            this.phase += (2 * Math.PI * frequency) / this.sampleRate;
            this.out.left[index] = sample;
            this.out.right[index] = sample;
        }
    }
}

type BiquadCoefficients = { b0: number; b1: number; b2: number; a1: number; a2: number };

function computeBiquadCoefficients(input: {
    type: string;
    frequency: number;
    q: number;
    gainDb: number;
    sampleRate: number;
}): BiquadCoefficients {
    const clampedFrequency = Math.max(10, Math.min(input.sampleRate * 0.49, input.frequency));
    const w0 = (2 * Math.PI * clampedFrequency) / input.sampleRate;
    const cosW0 = Math.cos(w0);
    const sinW0 = Math.sin(w0);
    const alphaQ = sinW0 / Math.max(1e-6, 2 * input.q);
    const alphaQdB = sinW0 / (2 * 10 ** (input.q / 20));
    const amplitude = 10 ** (input.gainDb / 40);

    const normalize = (b0: number, b1: number, b2: number, a0: number, a1: number, a2: number): BiquadCoefficients => ({
        b0: b0 / a0,
        b1: b1 / a0,
        b2: b2 / a0,
        a1: a1 / a0,
        a2: a2 / a0,
    });

    if (input.type === 'lowpass') {
        const b1 = 1 - cosW0;
        return normalize(b1 / 2, b1, b1 / 2, 1 + alphaQdB, -2 * cosW0, 1 - alphaQdB);
    }
    if (input.type === 'highpass') {
        const b1 = -(1 + cosW0);
        return normalize(-b1 / 2, b1, -b1 / 2, 1 + alphaQdB, -2 * cosW0, 1 - alphaQdB);
    }
    if (input.type === 'bandpass') {
        return normalize(alphaQ, 0, -alphaQ, 1 + alphaQ, -2 * cosW0, 1 - alphaQ);
    }
    if (input.type === 'notch') {
        return normalize(1, -2 * cosW0, 1, 1 + alphaQ, -2 * cosW0, 1 - alphaQ);
    }
    if (input.type === 'peaking') {
        return normalize(
            1 + alphaQ * amplitude,
            -2 * cosW0,
            1 - alphaQ * amplitude,
            1 + alphaQ / amplitude,
            -2 * cosW0,
            1 - alphaQ / amplitude
        );
    }
    const alphaS = (sinW0 / 2) * Math.SQRT2;
    const twoSqrtAAlpha = 2 * Math.sqrt(amplitude) * alphaS;
    const sign = input.type === 'lowshelf' ? 1 : -1;
    return normalize(
        amplitude * (amplitude + 1 - sign * (amplitude - 1) * cosW0 + twoSqrtAAlpha),
        2 * sign * amplitude * (amplitude - 1 - sign * (amplitude + 1) * cosW0),
        amplitude * (amplitude + 1 - sign * (amplitude - 1) * cosW0 - twoSqrtAAlpha),
        amplitude + 1 + sign * (amplitude - 1) * cosW0 + twoSqrtAAlpha,
        -2 * sign * (amplitude - 1 + sign * (amplitude + 1) * cosW0),
        amplitude + 1 + sign * (amplitude - 1) * cosW0 - twoSqrtAAlpha
    );
}

class HarnessBiquadFilterNode extends HarnessAudioNode {
    type = 'lowpass';
    private readonly state = [
        { x1: 0, x2: 0, y1: 0, y2: 0 },
        { x1: 0, x2: 0, y1: 0, y2: 0 },
    ];

    constructor(
        readonly frequency: HarnessAudioParam,
        readonly Q: HarnessAudioParam,
        readonly gain: HarnessAudioParam,
        readonly detune: HarnessAudioParam,
        private readonly sampleRate: number
    ) {
        super();
    }

    protected override transform(): void {
        const at = (this.renderedQuantum * QUANTUM_FRAMES) / this.sampleRate;
        const { b0, b1, b2, a1, a2 } = computeBiquadCoefficients({
            type: this.type,
            frequency: this.frequency.sample(at) * 2 ** (this.detune.sample(at) / 1200),
            q: this.Q.sample(at),
            gainDb: this.gain.sample(at),
            sampleRate: this.sampleRate,
        });
        const channels: Array<keyof StereoBlock> = ['left', 'right'];
        for (const [channel, key] of channels.entries()) {
            const data = this.out[key];
            const state = this.state[channel]!;
            for (let index = 0; index < QUANTUM_FRAMES; index += 1) {
                const x0 = data[index]!;
                const y0 = b0 * x0 + b1 * state.x1 + b2 * state.x2 - a1 * state.y1 - a2 * state.y2;
                state.x2 = state.x1;
                state.x1 = x0;
                state.y2 = state.y1;
                state.y1 = y0;
                data[index] = y0;
            }
        }
    }
}

class HarnessWaveShaperNode extends HarnessAudioNode {
    curve: Float32Array | null = null;
    oversample = 'none';

    protected override transform(): void {
        const { curve } = this;
        if (!curve || curve.length === 0) {
            return;
        }
        const lastIndex = curve.length - 1;
        const channels: Array<keyof StereoBlock> = ['left', 'right'];
        for (const key of channels) {
            const data = this.out[key];
            for (let index = 0; index < QUANTUM_FRAMES; index += 1) {
                const clamped = Math.max(-1, Math.min(1, data[index]!));
                const position = ((clamped + 1) / 2) * lastIndex;
                const lower = Math.min(lastIndex, Math.floor(position));
                const upper = Math.min(lastIndex, lower + 1);
                const fraction = position - lower;
                data[index] = curve[lower]! + fraction * (curve[upper]! - curve[lower]!);
            }
        }
    }
}

class HarnessAnalyserNode extends HarnessAudioNode {
    fftSize = 2048;
    smoothingTimeConstant = 0.8;
    get frequencyBinCount(): number {
        return this.fftSize / 2;
    }
    getFloatTimeDomainData(data: Float32Array): void {
        data.fill(0);
    }
    getFloatFrequencyData(data: Float32Array): void {
        data.fill(-Infinity);
    }
}

class HarnessConstantSourceNode extends HarnessAudioNode {
    override numberOfInputs = 0;
    private startFrame: number | null = null;
    private stopFrame = Infinity;

    constructor(
        readonly offset: HarnessAudioParam,
        private readonly sampleRate: number
    ) {
        super();
    }

    start(when = 0): void {
        this.startFrame = Math.round(when * this.sampleRate);
    }

    stop(when = Infinity): void {
        this.stopFrame = Math.min(this.stopFrame, Math.round(when * this.sampleRate));
    }

    protected override transform(): void {
        if (this.startFrame === null) {
            return;
        }
        const blockStart = this.renderedQuantum * QUANTUM_FRAMES;
        for (let index = 0; index < QUANTUM_FRAMES; index += 1) {
            const frame = blockStart + index;
            if (frame < this.startFrame || frame >= this.stopFrame) {
                continue;
            }
            const value = this.offset.sample(frame / this.sampleRate);
            this.out.left[index] = value;
            this.out.right[index] = value;
        }
    }
}

class HarnessOfflineAudioContext {
    readonly destination = new HarnessAudioNode();
    readonly audioWorklet = { addModule: async (): Promise<void> => undefined };
    currentTime = 0;
    state: AudioContextState = 'suspended';
    private readonly checkpoints = new Map<number, Array<() => void>>();
    private resumeRender: (() => void) | null = null;

    constructor(
        readonly numberOfChannels: number,
        readonly length: number,
        readonly sampleRate: number
    ) {
        this.destination.channelCount = Math.min(2, numberOfChannels);
        this.destination.channelCountMode = 'explicit';
    }

    createGain(): HarnessGainNode {
        return new HarnessGainNode(new HarnessAudioParam(1), this.sampleRate);
    }

    createStereoPanner(): HarnessStereoPannerNode {
        return new HarnessStereoPannerNode(new HarnessAudioParam(0), this.sampleRate);
    }

    createDelay(maxDelayTime = 1): HarnessDelayNode {
        return new HarnessDelayNode(new HarnessAudioParam(0), this.sampleRate, maxDelayTime);
    }

    createDynamicsCompressor(): HarnessDynamicsCompressorNode {
        return new HarnessDynamicsCompressorNode(
            this,
            new HarnessAudioParam(-24),
            new HarnessAudioParam(30),
            new HarnessAudioParam(12),
            new HarnessAudioParam(0.003),
            new HarnessAudioParam(0.25),
            this.sampleRate
        );
    }

    createBufferSource(): HarnessAudioBufferSourceNode {
        return new HarnessAudioBufferSourceNode(new HarnessAudioParam(1), new HarnessAudioParam(0), this.sampleRate);
    }

    createOscillator(): HarnessOscillatorNode {
        return new HarnessOscillatorNode(new HarnessAudioParam(440), new HarnessAudioParam(0), this.sampleRate);
    }

    createBiquadFilter(): HarnessBiquadFilterNode {
        return new HarnessBiquadFilterNode(
            new HarnessAudioParam(350),
            new HarnessAudioParam(1),
            new HarnessAudioParam(0),
            new HarnessAudioParam(0),
            this.sampleRate
        );
    }

    createAnalyser(): HarnessAnalyserNode {
        return new HarnessAnalyserNode();
    }

    createChannelMerger(_numberOfInputs = 6): HarnessAudioNode {
        return new HarnessAudioNode();
    }

    createChannelSplitter(_numberOfOutputs = 6): HarnessAudioNode {
        return new HarnessAudioNode();
    }

    createWaveShaper(): HarnessWaveShaperNode {
        return new HarnessWaveShaperNode();
    }

    createConstantSource(): HarnessConstantSourceNode {
        return new HarnessConstantSourceNode(new HarnessAudioParam(1), this.sampleRate);
    }

    createBuffer(numberOfChannels: number, length: number, sampleRate: number): HarnessAudioBuffer {
        return new HarnessAudioBuffer({ numberOfChannels, length, sampleRate });
    }

    suspend(seconds: number): Promise<void> {
        const frame = Math.round(seconds * this.sampleRate);
        return new Promise<void>((resolve) => {
            const existing = this.checkpoints.get(frame) ?? [];
            existing.push(resolve);
            this.checkpoints.set(frame, existing);
        });
    }

    resume(): Promise<void> {
        const resume = this.resumeRender;
        this.resumeRender = null;
        resume?.();
        return Promise.resolve();
    }

    close(): Promise<void> {
        this.state = 'closed';
        return Promise.resolve();
    }

    async startRendering(): Promise<AudioBuffer> {
        this.state = 'running';
        const left = new Float32Array(this.length);
        const right = new Float32Array(this.length);

        for (let frame = 0; frame < this.length; frame += QUANTUM_FRAMES) {
            const checkpointResolvers = this.checkpoints.get(frame);
            if (checkpointResolvers && checkpointResolvers.length > 0) {
                this.checkpoints.delete(frame);
                for (const resolveCheckpoint of checkpointResolvers) {
                    const resumed = new Promise<void>((resolve) => {
                        this.resumeRender = resolve;
                    });
                    resolveCheckpoint();
                    await resumed;
                }
            }
            this.currentTime = frame / this.sampleRate;
            const block = this.destination.render(frame / QUANTUM_FRAMES);
            const count = Math.min(QUANTUM_FRAMES, this.length - frame);
            left.set(block.left.subarray(0, count), frame);
            right.set(block.right.subarray(0, count), frame);
        }

        this.state = 'closed';
        const result = new AudioBuffer({
            numberOfChannels: this.numberOfChannels,
            length: this.length,
            sampleRate: this.sampleRate,
        });
        result.copyToChannel(left, 0);
        if (this.numberOfChannels > 1) {
            result.copyToChannel(right, 1);
        }
        return result;
    }
}

function createStereoFixtureBuffer(durationSeconds = 4, sampleRate = activeSampleRate()): AudioBuffer {
    const length = Math.round(durationSeconds * sampleRate);
    const buffer = new AudioBuffer({ length, numberOfChannels: 2, sampleRate });
    const left = buffer.getChannelData(0);
    const right = buffer.getChannelData(1);
    for (let frame = 0; frame < length; frame += 1) {
        const time = frame / sampleRate;
        left[frame] = 0.4 * Math.sin(2 * Math.PI * 220 * time);
        right[frame] = 0.3 * Math.sin(2 * Math.PI * 330 * time + 0.5);
    }
    return buffer;
}

function createImpulseFixtureBuffer(
    impulseFrame: number,
    durationSeconds = 4,
    sampleRate = activeSampleRate()
): AudioBuffer {
    const length = Math.round(durationSeconds * sampleRate);
    const buffer = new AudioBuffer({ length, numberOfChannels: 2, sampleRate });
    const left = buffer.getChannelData(0);
    const right = buffer.getChannelData(1);
    left[impulseFrame] = 0.9;
    right[impulseFrame] = 0.9;
    return buffer;
}

function rmsBetween(buffer: AudioBuffer, channel: number, startSeconds: number, endSeconds: number): number {
    const data = buffer.getChannelData(channel);
    const startFrame = Math.max(0, Math.floor(startSeconds * buffer.sampleRate));
    const endFrame = Math.min(data.length, Math.floor(endSeconds * buffer.sampleRate));
    let sum = 0;
    for (let index = startFrame; index < endFrame; index += 1) {
        const sample = data[index] ?? 0;
        sum += sample * sample;
    }
    return Math.sqrt(sum / Math.max(1, endFrame - startFrame));
}

function maxDiffBetween(
    a: AudioBuffer,
    b: AudioBuffer,
    channel: number,
    startSeconds: number,
    endSeconds: number
): number {
    const dataA = a.getChannelData(channel);
    const dataB = b.getChannelData(channel);
    const startFrame = Math.max(0, Math.floor(startSeconds * a.sampleRate));
    const endFrame = Math.min(dataA.length, dataB.length, Math.floor(endSeconds * a.sampleRate));
    let maxDiff = 0;
    for (let index = startFrame; index < endFrame; index += 1) {
        const diff = Math.abs((dataA[index] ?? 0) - (dataB[index] ?? 0));
        if (diff > maxDiff) {
            maxDiff = diff;
        }
    }
    return maxDiff;
}

function findPeakFrame(buffer: AudioBuffer, channel: number): number {
    const data = buffer.getChannelData(channel);
    let bestFrame = -1;
    let bestAmp = -1;
    for (let index = 0; index < data.length; index += 1) {
        const amp = Math.abs(data[index] ?? 0);
        if (amp > bestAmp) {
            bestAmp = amp;
            bestFrame = index;
        }
    }
    return bestFrame;
}

function makeAudioClip(overrides: Partial<Clip> = {}): Clip {
    return {
        id: 'clip-1',
        trackId: 'track-1',
        name: 'Clip 1',
        startBeat: SELECTION_START_BEAT,
        endBeat: SELECTION_END_BEAT,
        type: 'audio',
        audioBufferId: 'src-buf-1',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ffffff',
        locked: false,
        muted: false,
        ...overrides,
    };
}

function makeMidiClip(overrides: Partial<Clip> = {}): Clip {
    return {
        id: 'midi-clip-1',
        trackId: 'track-1',
        name: 'MIDI Clip',
        startBeat: SELECTION_START_BEAT,
        endBeat: SELECTION_END_BEAT,
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ffffff',
        locked: false,
        muted: false,
        ...overrides,
    };
}

function makeLane(
    overrides: Partial<AutomationLane> & Pick<AutomationLane, 'id' | 'trackId' | 'parameterId'>
): AutomationLane {
    return {
        parameterName: overrides.parameterId,
        points: [],
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        minValue: 0,
        maxValue: 1,
        ...overrides,
    };
}

function makeAdjustmentLayer(overrides: Partial<AdjustmentLayer>): AdjustmentLayer {
    return {
        id: 'adj-1',
        name: 'Volume Layer',
        effectType: 'volume',
        parameters: [{ name: 'Gain', value: -6, min: -60, max: 12, unit: 'dB' }],
        affectedTrackIds: [],
        insertionIndex: 0,
        regions: [],
        enabled: true,
        mix: 1,
        color: '#ffffff',
        ...overrides,
    };
}

function setTracks(tracks: Track[], selectedTrackId: string | null = 'track-1'): void {
    trackStore.set({ tracks, selectedTrackId, ghostClips: [] });
    flushAutomergeStorageWrites();
}

async function exportMix(durationBeats = SELECTION_END_BEAT): Promise<AudioBuffer> {
    const input = captureOfflineRenderInput({ startBeat: 0, durationBeats, sampleRate: activeSampleRate() });
    return renderOfflineInput(input);
}

function expectStereoParity(before: AudioBuffer, after: AudioBuffer, startSeconds = 0.05, endSeconds = 3.95): void {
    for (const channel of [0, 1]) {
        const beforeRms = rmsBetween(before, channel, startSeconds, endSeconds);
        const afterRms = rmsBetween(after, channel, startSeconds, endSeconds);
        expect(beforeRms).toBeGreaterThan(0.01);
        expect(afterRms / beforeRms).toBeCloseTo(1.0, 4);
        expect(maxDiffBetween(before, after, channel, startSeconds, endSeconds)).toBeLessThan(1e-4);
    }
}

describe('bounceSelection full-mix render parity (issue #9002)', () => {
    beforeEach(() => {
        vi.stubGlobal('AudioBuffer', HarnessAudioBuffer);
        vi.stubGlobal('OfflineAudioContext', HarnessOfflineAudioContext);
        vi.stubGlobal(
            'StereoPannerNode',
            class {
                constructor(_ctx: unknown, options?: { pan?: number }) {
                    return new HarnessStereoPannerNode(new HarnessAudioParam(options?.pan ?? 0), activeSampleRate());
                }
            }
        );

        fillAudioEngineToken();
        fillActionDispatchRegisteredPorts();
        registerProjectSlotProjections();
        registerDeviceEnginePorts();
        registerSupportingServicePorts();
        configureOfflineRenderProjections();
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());

        setNotificationEventBus({
            emit: async () => undefined,
            on: () => () => undefined,
        });

        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('bounce selection render parity');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        configureAutomergeStoragePort({
            getDoc: (id) => getCrdtDoc(id),
            getDocHeads: (id) => {
                const doc = getCrdtDoc(id);
                return doc ? getHeads(doc) : undefined;
            },
            hasDoc: (id) => getCrdtDoc(id) !== undefined,
            mutateDoc: ({ docId, changeFn, beforeChange, changedKeys, message, snapshotTransaction }) => {
                mutateCrdtDoc({
                    id: docId,
                    changeFn,
                    beforeChange,
                    localSlots: changedKeys,
                    message,
                    snapshotTransaction,
                });
            },
        });
        projectCrdtToStores({ resetProjections: true });

        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        setArrangementEventBus({ emit: async () => undefined });
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: recordActionHistoryEntry,
            markReverted: markActionHistoryEntryReverted,
            clear: clearActionHistory,
        });

        projectStore.set(structuredClone(defaultProjectStoreState));
        arrangementStore.set({
            activeArrangementId: defaultArrangementId,
            arrangements: [
                {
                    id: defaultArrangementId,
                    name: 'Arrangement 1',
                    tracks: { tracks: [], selectedTrackId: null },
                    automation: { lanes: [] },
                    midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
                },
            ],
        });
        transportStore.set({ ...defaultTransportState, tempo: TEMPO_BPM });
        tempoMapStore.set({ changes: [] });
        automationStore.set({ lanes: [] });
        takeLaneStore.set({ lanes: [] });
        adjustmentLayerStore.set({ layers: [] });
        sidechainStore.set({ routes: [] });
        setActiveYeastDevice(null);
        yeastStore.set({ processors: [], uiLevel: 1 });
        setMidiStoreState({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        flushAutomergeStorageWrites();

        clearCachedAudioBuffers();
        cacheAudioBuffer({ bufferId: 'src-buf-1', buffer: createStereoFixtureBuffer() });
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        clearCachedAudioBuffers();
        clearHandlerRegistry();
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' }),
            clear: () => undefined,
        });
        setActiveYeastDevice(null);
        yeastStore.set({ processors: [], uiLevel: 1 });
        adjustmentLayerStore.set({ layers: [] });
        automationStore.set({ lanes: [] });
        sidechainStore.set({ routes: [] });
        takeLaneStore.set({ lanes: [] });
        setMidiStoreState({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('1. audio track with fader 0.8 and pan 0 keeps exact mix parity', async () => {
        const track = createTrack({ id: 'track-1', name: 'Audio', kind: 'audio', gain: 0.8 });
        track.clips = [makeAudioClip()];
        setTracks([track]);

        const before = await exportMix();
        expect(await bounceSelection('track-1', SELECTION_START_BEAT, SELECTION_END_BEAT)).toBe(true);
        const after = await exportMix();

        expectStereoParity(before, after);
    });

    it('2. audio track with fader 0.8 and pan -0.5 (50% left) does not double-pan', async () => {
        const track: Track = {
            ...createTrack({ id: 'track-1', name: 'Audio', kind: 'audio', gain: 0.8 }),
            pan: -25,
            clips: [makeAudioClip()],
        };
        setTracks([track]);

        const before = await exportMix();
        expect(await bounceSelection('track-1', SELECTION_START_BEAT, SELECTION_END_BEAT)).toBe(true);
        const after = await exportMix();

        expect(rmsBetween(after, 0, 0.05, 3.95)).toBeGreaterThan(rmsBetween(after, 1, 0.05, 3.95));
        expectStereoParity(before, after);
    });

    it('3. audio track with builtin-gain insert at -6 dB does not double-attenuate', async () => {
        const gainInsert: Device = {
            id: 'gain-1',
            name: 'Gain',
            type: 'builtin-gain',
            bypassed: false,
            parameterValues: { 'gain-level': -6 },
        };
        const track: Track = {
            ...createTrack({ id: 'track-1', name: 'Audio', kind: 'audio', gain: 1 }),
            devices: [gainInsert],
            clips: [makeAudioClip()],
        };
        setTracks([track]);

        const before = await exportMix();
        expect(await bounceSelection('track-1', SELECTION_START_BEAT, SELECTION_END_BEAT)).toBe(true);
        const after = await exportMix();

        expectStereoParity(before, after);
    });

    it('4. audio track with send 0.5 to an empty bus does not double-send', async () => {
        const bus = createTrack({ id: 'bus-1', name: 'Bus', kind: 'bus', gain: 1 });
        const track: Track = {
            ...createTrack({ id: 'track-1', name: 'Audio', kind: 'audio', gain: 1 }),
            sends: [{ busId: 'bus-1', level: 0.5, preFader: false }],
            clips: [makeAudioClip()],
        };
        setTracks([track, bus]);

        const before = await exportMix();
        expect(await bounceSelection('track-1', SELECTION_START_BEAT, SELECTION_END_BEAT)).toBe(true);
        const after = await exportMix();

        expectStereoParity(before, after);
    });

    it('5. audio track with volume automation held at 0.5 does not double-apply', async () => {
        const track: Track = {
            ...createTrack({ id: 'track-1', name: 'Audio', kind: 'audio', gain: 1 }),
            clips: [makeAudioClip()],
        };
        setTracks([track]);
        automationStore.set({
            lanes: [
                makeLane({
                    id: 'lane-vol',
                    trackId: 'track-1',
                    parameterId: 'gain',
                    parameterName: 'Gain',
                    minValue: 0,
                    maxValue: FADER_MAX_GAIN,
                    points: [
                        { id: 'p1', beat: 0, value: 0.5, curve: 'step', tension: 0 },
                        { id: 'p2', beat: 4, value: 0.5, curve: 'step', tension: 0 },
                    ],
                }),
            ],
        });
        flushAutomergeStorageWrites();

        const before = await exportMix();
        expect(await bounceSelection('track-1', SELECTION_START_BEAT, SELECTION_END_BEAT)).toBe(true);
        const after = await exportMix();

        expectStereoParity(before, after);
    });

    it('6. audio track with pan automation held at -0.5 does not double-pan', async () => {
        const track: Track = {
            ...createTrack({ id: 'track-1', name: 'Audio', kind: 'audio', gain: 1 }),
            clips: [makeAudioClip()],
        };
        setTracks([track]);
        automationStore.set({
            lanes: [
                makeLane({
                    id: 'lane-pan',
                    trackId: 'track-1',
                    parameterId: 'pan',
                    parameterName: 'Pan',
                    minValue: -1,
                    maxValue: 1,
                    points: [
                        { id: 'p1', beat: 0, value: -0.5, curve: 'step', tension: 0 },
                        { id: 'p2', beat: 4, value: -0.5, curve: 'step', tension: 0 },
                    ],
                }),
            ],
        });
        flushAutomergeStorageWrites();

        const before = await exportMix();
        expect(await bounceSelection('track-1', SELECTION_START_BEAT, SELECTION_END_BEAT)).toBe(true);
        const after = await exportMix();

        expect(rmsBetween(after, 0, 0.05, 3.95)).toBeGreaterThan(rmsBetween(after, 1, 0.05, 3.95));
        expectStereoParity(before, after);
    });

    it('7. audio track under a VCA master at 0.5 keeps exact mix parity', async () => {
        const vca = createTrack({ id: 'vca-1', name: 'VCA', kind: 'vca', gain: 0.5 });
        const track: Track = {
            ...createTrack({ id: 'track-1', name: 'Audio', kind: 'audio', gain: 0.8 }),
            vcaGroupId: 'vca-1',
            clips: [makeAudioClip()],
        };
        setTracks([track, vca]);

        const before = await exportMix();
        expect(await bounceSelection('track-1', SELECTION_START_BEAT, SELECTION_END_BEAT)).toBe(true);
        const after = await exportMix();

        expectStereoParity(before, after);
    });

    it('8. audio track under an adjustment layer gain at -6 dB does not double-attenuate', async () => {
        const track: Track = {
            ...createTrack({ id: 'track-1', name: 'Audio', kind: 'audio', gain: 1 }),
            clips: [makeAudioClip()],
        };
        setTracks([track]);
        adjustmentLayerStore.set({
            layers: [makeAdjustmentLayer({})],
        });
        flushAutomergeStorageWrites();

        const before = await exportMix();
        expect(await bounceSelection('track-1', SELECTION_START_BEAT, SELECTION_END_BEAT)).toBe(true);
        const after = await exportMix();

        expectStereoParity(before, after);
    });

    it('9. audio track with fader at 0 prints at unity and exports full signal at 1.0', async () => {
        const unityRefTrack = createTrack({ id: 'track-1', name: 'Audio', kind: 'audio', gain: 1 });
        unityRefTrack.clips = [makeAudioClip()];
        setTracks([unityRefTrack]);
        const unityExport = await exportMix();

        const zeroFaderTrack = createTrack({ id: 'track-1', name: 'Audio', kind: 'audio', gain: 0 });
        zeroFaderTrack.clips = [makeAudioClip()];
        setTracks([zeroFaderTrack]);

        const silentBefore = await exportMix();
        expect(rmsBetween(silentBefore, 0, 0.05, 3.95)).toBe(0);

        expect(await bounceSelection('track-1', SELECTION_START_BEAT, SELECTION_END_BEAT)).toBe(true);

        const afterTracks = (trackStore.value?.tracks ?? []).map((candidate) =>
            candidate.id === 'track-1' ? { ...candidate, gain: 1.0 } : candidate
        );
        setTracks(afterTracks);
        const raisedAfter = await exportMix();

        expectStereoParity(unityExport, raisedAfter);
    });

    it('10. MIDI track with default Synth and lowered fader (0.5) keeps exact mix parity', async () => {
        const track: Track = {
            ...createTrack({ id: 'track-1', name: 'Synth', kind: 'midi', gain: 0.5 }),
            clips: [makeMidiClip()],
        };
        setTracks([track]);
        setMidiStoreState({
            notesByClipId: {
                'midi-clip-1': [{ id: 'n1', pitch: 60, startBeat: 0.5, duration: 2.5, velocity: 100 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        flushAutomergeStorageWrites();

        const before = await exportMix();
        expect(await bounceSelection('track-1', SELECTION_START_BEAT, SELECTION_END_BEAT)).toBe(true);
        const after = await exportMix();

        expectStereoParity(before, after, 0.6, 2.9);
    });

    it('11. MIDI track with default Synth and builtin-gain insert at -6 dB keeps exact mix parity', async () => {
        const track = createTrack({ id: 'track-1', name: 'Synth', kind: 'midi', gain: 1 });
        track.devices.push({
            id: 'gain-1',
            name: 'Gain',
            type: 'builtin-gain',
            bypassed: false,
            parameterValues: { 'gain-level': -6 },
        });
        track.clips = [makeMidiClip()];
        setTracks([track]);
        setMidiStoreState({
            notesByClipId: {
                'midi-clip-1': [{ id: 'n1', pitch: 60, startBeat: 0.5, duration: 2.5, velocity: 100 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        flushAutomergeStorageWrites();

        const before = await exportMix();
        expect(await bounceSelection('track-1', SELECTION_START_BEAT, SELECTION_END_BEAT)).toBe(true);
        const after = await exportMix();

        expectStereoParity(before, after, 0.6, 2.9);
    });

    it('12. MIDI track with Yeast transposer (+12 semitones) stays printed and matches transposed export', async () => {
        const untransposedTrack: Track = {
            ...createTrack({ id: 'track-1', name: 'Synth', kind: 'midi', gain: 0.5 }),
            clips: [makeMidiClip()],
        };
        setTracks([untransposedTrack]);
        setMidiStoreState({
            notesByClipId: {
                'midi-clip-1': [{ id: 'n1', pitch: 60, startBeat: 0.5, duration: 2.5, velocity: 100 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        flushAutomergeStorageWrites();
        const untransposedExport = await exportMix();

        const yeastDevice: Device = {
            id: 'yeast-1',
            name: 'Yeast',
            type: 'yeast',
            bypassed: false,
            parameterValues: {},
        };
        const yeastTrack: Track = {
            ...createTrack({ id: 'track-1', name: 'Synth', kind: 'midi', gain: 0.5 }),
            devices: [yeastDevice, ...untransposedTrack.devices],
            clips: [makeMidiClip()],
        };
        setTracks([yeastTrack]);
        setActiveYeastDevice('yeast-1');
        const transposer: YeastProcessorInfo = {
            id: 'tp-1',
            type: 'transposer',
            name: 'Transposer',
            bypassed: false,
            params: { semitones: 12 },
        };
        yeastStore.set({ processors: [transposer], uiLevel: 1 });
        flushAutomergeStorageWrites();

        const beforeTransposed = await exportMix();
        expect(maxDiffBetween(beforeTransposed, untransposedExport, 0, 0.6, 2.9)).toBeGreaterThan(0.05);

        expect(await bounceSelection('track-1', SELECTION_START_BEAT, SELECTION_END_BEAT)).toBe(true);
        const after = await exportMix();

        expectStereoParity(beforeTransposed, after, 0.6, 2.9);
        expect(maxDiffBetween(after, untransposedExport, 0, 0.6, 2.9)).toBeGreaterThan(0.05);
    });

    it('13. audio track with latent builtin-compressor does not over-crop printed latency', async () => {
        const impulseFrame = activeSampleRate(); // Beat 1 (1.0 s) inside selection [0, 4]
        cacheAudioBuffer({ bufferId: 'impulse-buf', buffer: createImpulseFixtureBuffer(impulseFrame) });

        const compressor: Device = {
            id: 'comp-1',
            name: 'Compressor',
            type: 'builtin-compressor',
            bypassed: false,
            parameterValues: {},
        };
        const track: Track = {
            ...createTrack({ id: 'track-1', name: 'Audio', kind: 'audio', gain: 1 }),
            devices: [compressor],
            clips: [makeAudioClip({ audioBufferId: 'impulse-buf' })],
        };
        setTracks([track]);

        const before = await exportMix();
        const peakFrameBefore = findPeakFrame(before, 0);
        expect(peakFrameBefore).toBeGreaterThan(0);
        expect(Math.abs(before.getChannelData(0)[peakFrameBefore]!)).toBeCloseTo(0.7 * 0.8, 4);

        expect(await bounceSelection('track-1', SELECTION_START_BEAT, SELECTION_END_BEAT)).toBe(true);
        const after = await exportMix();
        const peakFrameAfter = findPeakFrame(after, 0);

        expect(peakFrameAfter).toBe(peakFrameBefore);
        const peakRatio = Math.abs(
            after.getChannelData(0)[peakFrameAfter]! / before.getChannelData(0)[peakFrameBefore]!
        );
        expect(peakRatio).toBeCloseTo(1.0, 4);
    });
});
