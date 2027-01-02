import {
    advanceWorkletFrameClock,
    createWorkletFrameClock,
    WORKLET_RENDER_QUANTUM_FRAMES,
} from '#/infra/audioWorklet/workletFrameClock';

import {
    NO_IMMEDIATE_FRAME,
    readTransientShaperControl,
    type TransientShaperControl,
    type TransientShaperControlSnapshot,
    viewTransientShaperControl,
} from '../models/TransientShaperControl';
import { resolveProcessorWasmModule } from '../transformers/resolveProcessorWasmModule';
import { initSync, TransientShaperInstance } from '../wasm/daw_dsp.js';

import { EffectRestGate, fillSilentChannels, isBlockSilent, isOutputQuiet } from './effectRestGate';

const RESET_FAULT_EPOCH = 16_777_215;

type ImmediateGain = { value: number; frame: number };
type ControlMessage = { type: string };

function processorControl(options: unknown): TransientShaperControl | null {
    if (typeof options !== 'object' || options === null || !('processorOptions' in options)) {
        return null;
    }
    const processorOptions = options.processorOptions;
    if (typeof processorOptions !== 'object' || processorOptions === null || !('control' in processorOptions)) {
        return null;
    }
    return viewTransientShaperControl(processorOptions.control);
}

function gainAtFrame(values: Float32Array | undefined, frame: number): number {
    return values?.[values.length === 1 ? 0 : frame] ?? Number.NaN;
}

/** An immediate write wins on its exact frame; every other frame reads the AudioParam. */
function gainForFrame(
    immediate: ImmediateGain,
    immediateIndex: number,
    values: Float32Array | undefined,
    frame: number
): number {
    return frame === immediateIndex ? immediate.value : gainAtFrame(values, frame);
}

function channelAt(channels: Float32Array[] | undefined, index: number): Float32Array | undefined {
    return channels ? channels[index] : undefined;
}

function channelLength(channel: Float32Array | undefined): number {
    return channel ? channel.length : 0;
}

function channelSample(channel: Float32Array | undefined, frame: number): number {
    return channel ? (channel[frame] ?? 0) : 0;
}

class TransientShaperProcessor extends AudioWorkletProcessor {
    private instance: TransientShaperInstance | null = null;
    private disposed = false;
    private faulted = false;
    private readonly clock = createWorkletFrameClock();
    private resetEpoch = 0;
    private readonly restGate = new EffectRestGate();
    private readonly lastGains = new Float32Array([1, 1]);

    get isResting(): boolean {
        return this.restGate.isResting;
    }

    get restedBlocks(): number {
        return this.restGate.restedBlocks;
    }
    // The host writes every bypass reset and immediate gain to the shared
    // control block as well as to its AudioParam. Chromium lands an AudioParam
    // event at a `currentTime` that sits above its integer frame one sample late
    // (a k-rate one a whole quantum late), so the frame a suspended context
    // resumes on is reached through the control block, read at the head of every
    // quantum. The port cannot carry it: Chromium dispatches each port message
    // as its own task on this thread, with no promise that a message posted
    // while the context was suspended runs before the quantum it resumes on.
    private readonly control: TransientShaperControl | null;
    private readonly shared: TransientShaperControlSnapshot = {
        resetEpoch: 0,
        attackGain: { value: 1, frame: NO_IMMEDIATE_FRAME },
        sustainGain: { value: 1, frame: NO_IMMEDIATE_FRAME },
    };

    static get parameterDescriptors(): Array<{
        name: string;
        defaultValue: number;
        minValue: number;
        maxValue: number;
        automationRate: 'a-rate' | 'k-rate';
    }> {
        return [
            { name: 'attackGain', defaultValue: 1, minValue: 0, maxValue: 2, automationRate: 'a-rate' },
            { name: 'sustainGain', defaultValue: 1, minValue: 0, maxValue: 2, automationRate: 'a-rate' },
            {
                name: '_resetEpoch',
                defaultValue: 0,
                minValue: 0,
                maxValue: RESET_FAULT_EPOCH,
                automationRate: 'k-rate',
            },
        ];
    }

    constructor(...args: unknown[]) {
        super();
        let module = resolveProcessorWasmModule(args[0]);
        this.control = processorControl(args[0]);
        this.port.onmessage = (event: MessageEvent<ControlMessage>) => {
            if (event.data.type === 'dispose') {
                if (!this.disposed) {
                    this.disposed = true;
                    this.instance?.free();
                    this.instance = null;
                }
                this.port.postMessage({ type: 'disposed' });
                return;
            }
            if (this.disposed || this.faulted || event.data.type !== 'init' || this.instance) {
                return;
            }
            try {
                if (!module) {
                    throw new TypeError('Transient Shaper requires a compiled WASM module');
                }
                if (!this.control) {
                    throw new TypeError('Transient Shaper requires a shared control block');
                }
                initSync({ module });
                module = null;
                this.instance = new TransientShaperInstance(sampleRate);
                this.port.postMessage({ type: 'ready', latency: 0 });
            } catch (error) {
                this.faulted = true;
                this.port.postMessage({ type: 'error', message: String(error) });
            }
        };
    }

    process(inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>): boolean {
        advanceWorkletFrameClock(this.clock, currentFrame, WORKLET_RENDER_QUANTUM_FRAMES);
        const output = outputs[0];
        if (this.control) {
            readTransientShaperControl(this.control, this.shared);
        }
        const epoch = Math.max(parameters._resetEpoch?.[0] ?? 0, this.shared.resetEpoch);
        if (epoch >= RESET_FAULT_EPOCH) {
            this.faulted = true;
        }
        const instance = this.instance;
        if (this.disposed || this.faulted || !instance) {
            if (output) {
                for (const channel of output) {
                    channel.fill(0);
                }
            }
            return !this.disposed && !this.faulted;
        }
        if (epoch !== this.resetEpoch) {
            instance.reset();
            this.resetEpoch = epoch;
            this.restGate.wake();
        }
        this.render(instance, inputs, output, parameters);
        return true;
    }

    private checkParamChanged(index: 0 | 1, values: Float32Array | undefined): boolean {
        if (!values || values.length === 0) {
            return false;
        }
        if (values.length > 1) {
            this.lastGains[index] = values[values.length - 1] ?? this.lastGains[index] ?? 1;
            return true;
        }
        const next = values[0] ?? 1;
        if (next !== this.lastGains[index]) {
            this.lastGains[index] = next;
            return true;
        }
        return false;
    }

    private hasParamWake(parameters: Record<string, Float32Array>, frames: number): boolean {
        const blockStart = this.clock.frame;
        const attackIndex = this.shared.attackGain.frame - blockStart;
        const sustainIndex = this.shared.sustainGain.frame - blockStart;
        const immediateWake =
            (attackIndex >= 0 && attackIndex < frames) || (sustainIndex >= 0 && sustainIndex < frames);
        const attackWake = this.checkParamChanged(0, parameters.attackGain);
        const sustainWake = this.checkParamChanged(1, parameters.sustainGain);
        return immediateWake || attackWake || sustainWake;
    }

    private render(
        instance: TransientShaperInstance,
        inputs: Float32Array[][],
        output: Float32Array[] | undefined,
        parameters: Record<string, Float32Array>
    ): void {
        const left = channelAt(output, 0);
        const right = channelAt(output, 1);
        const inLeft = channelAt(inputs[0], 0);
        const inRight = channelAt(inputs[0], 1) ?? inLeft;
        const frames = Math.max(channelLength(left), channelLength(right));
        if (this.hasParamWake(parameters, frames)) {
            this.restGate.wake();
        }
        const holdoverFrames = Math.ceil(Math.max(1, sampleRate));
        const inputSilent = isBlockSilent(inLeft, inRight, frames);
        if (this.restGate.shouldSkip(holdoverFrames, inputSilent)) {
            fillSilentChannels(output);
            return;
        }
        this.renderFrames(instance, inputs, output, parameters);
        const outputQuiet = isOutputQuiet(left, right, frames);
        this.restGate.recordProcessed(holdoverFrames, inputSilent && outputQuiet, frames);
    }

    private renderFrames(
        instance: TransientShaperInstance,
        inputs: Float32Array[][],
        output: Float32Array[] | undefined,
        parameters: Record<string, Float32Array>
    ): void {
        const left = channelAt(output, 0);
        const right = channelAt(output, 1);
        const inLeft = channelAt(inputs[0], 0);
        const inRight = channelAt(inputs[0], 1) ?? inLeft;
        const attackGain = parameters.attackGain;
        const sustainGain = parameters.sustainGain;
        const frames = Math.max(channelLength(left), channelLength(right));
        const immediateAttack = this.shared.attackGain;
        const immediateSustain = this.shared.sustainGain;
        const blockStart = this.clock.frame;
        const attackIndex = immediateAttack.frame - blockStart;
        const sustainIndex = immediateSustain.frame - blockStart;
        // Let unexpected WASM traps reach processorerror. The normal render
        // path creates no errors, messages, arrays or block-sized views.
        for (let frame = 0; frame < frames; frame++) {
            const attack = gainForFrame(immediateAttack, attackIndex, attackGain, frame);
            const sustain = gainForFrame(immediateSustain, sustainIndex, sustainGain, frame);
            if (left && frame < left.length) {
                left[frame] = instance.process_left(channelSample(inLeft, frame), attack, sustain);
            }
            if (right && frame < right.length) {
                right[frame] = instance.process_right(channelSample(inRight, frame), attack, sustain);
            }
        }
    }
}

registerProcessor('transient-shaper-processor', TransientShaperProcessor);
