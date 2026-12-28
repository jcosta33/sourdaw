import { beforeEach, describe, expect, it } from 'vitest';

import { controlRoomStore } from '#/modules/ControlRoom/stores';
import { getControlRoomHandlers, syncControlRoomMonitoring } from '#/modules/ControlRoom/useCases';
import { isFaustModule as matchesFaustModule } from '#/modules/PluginHost/useCases';
import { dbToGain } from '#/utils/audioLevelLaw';

import { composeWebAudioEngine } from '../createWebAudioEngine';

import type { AudioEngine } from '../../models/AudioEngineState';

/**
 * A pull-rendering fixture for the live listening path, in the spirit of
 * `offlineWorkletRenderHarness`: a model, not a browser, that actually computes
 * the samples a control-room gesture produces.
 *
 * What it models beyond summing and gain multiplication is the one piece of Web
 * Audio channel algebra the insert relies on: a `GainNode` with
 * `channelCountMode: 'explicit'` and `channelCount: 1` downmixes its stereo
 * input per the speakers interpretation — (L+R)/2 — and the mono result upmixes
 * back onto both output channels. `channelCountMode: 'max'` is pass-through.
 * `setTargetAtTime` applies its target directly: the smoothing law is the
 * platform's; what this spec observes is which value the insert was given.
 * `setValueAtTime` follows Chromium's step rule: a time below `currentTime` is
 * clamped up to it, and the value takes effect on the first frame at or after
 * the time, so a `currentTime` whose frame product sits above its integer frame
 * lands one sample late. `disconnect(target)` removes that edge, which a render
 * quantum observes from its first frame, as the control message queue does.
 * The graph itself is the engine's own wiring — the fixture only supplies the
 * nodes the engine asks the context for.
 */

const QUANTUM_FRAMES = 128;
const RENDER_FRAMES = 8192;
const SAMPLE_RATE = 48_000;

type StereoBlock = { left: Float32Array; right: Float32Array };

type FixtureClock = { readonly currentTime: number; readonly sampleRate: number };

type FixtureParam = {
    value: number;
    setTargetAtTime: (target: number, startTime: number, timeConstant: number) => void;
    setValueAtTime: (value: number, time: number) => void;
    cancelScheduledValues: (time: number) => void;
    valueAtFrame: (frame: number) => number;
};

function createParam(initialValue: number, clock: FixtureClock): FixtureParam {
    let steps: { frame: number; value: number }[] = [];
    const frameAt = (time: number): number => Math.ceil(time * clock.sampleRate);
    return {
        value: initialValue,
        setTargetAtTime(target: number): void {
            this.value = target;
        },
        setValueAtTime(value: number, time: number): void {
            const frame = frameAt(Math.max(time, clock.currentTime));
            steps = [...steps, { frame, value }].sort((left, right) => left.frame - right.frame);
        },
        cancelScheduledValues(time: number): void {
            const from = frameAt(time);
            steps = steps.filter((step) => step.frame < from);
        },
        valueAtFrame(frame: number): number {
            return steps.findLast((step) => step.frame <= frame)?.value ?? this.value;
        },
    };
}

abstract class FixtureNode {
    readonly sources: FixtureNode[] = [];
    readonly connectedTo: FixtureNode[] = [];
    numberOfInputs = 1;
    private renderedQuantum = -1;
    protected readonly out: StereoBlock = {
        left: new Float32Array(QUANTUM_FRAMES),
        right: new Float32Array(QUANTUM_FRAMES),
    };

    connect(target: FixtureNode, _outputIndex?: number): FixtureNode {
        this.connectedTo.push(target);
        target.sources.push(this);
        return target;
    }

    disconnect(target?: FixtureNode): void {
        const targets = target === undefined ? [...this.connectedTo] : [target];
        for (const destination of targets) {
            const edge = this.connectedTo.indexOf(destination);
            if (edge < 0) {
                throw new DOMException('Not connected to the given destination.', 'InvalidAccessError');
            }
            this.connectedTo.splice(edge, 1);
            destination.sources.splice(destination.sources.indexOf(this), 1);
        }
    }

    render(quantum: number): StereoBlock {
        if (this.renderedQuantum === quantum) {
            return this.out;
        }
        // Marked before recursing so a fan-out is summed once.
        this.renderedQuantum = quantum;
        this.out.left.fill(0);
        this.out.right.fill(0);
        for (const source of this.sources) {
            const input = source.render(quantum);
            for (let index = 0; index < QUANTUM_FRAMES; index++) {
                this.out.left[index] = (this.out.left[index] ?? 0) + (input.left[index] ?? 0);
                this.out.right[index] = (this.out.right[index] ?? 0) + (input.right[index] ?? 0);
            }
        }
        this.transform(quantum * QUANTUM_FRAMES);
        return this.out;
    }

    protected abstract transform(firstFrame: number): void;
}

class FixtureGainNode extends FixtureNode {
    readonly gain: FixtureParam;
    channelCount = 2;
    channelCountMode: ChannelCountMode = 'max';
    channelInterpretation: ChannelInterpretation = 'speakers';

    constructor(clock: FixtureClock) {
        super();
        this.gain = createParam(1, clock);
    }

    protected override transform(firstFrame: number): void {
        // The speakers-interpretation fold the monitoring insert relies on:
        // an explicit single-channel count downmixes (L+R)/2 and the mono
        // result upmixes back onto both output channels.
        if (this.channelCountMode === 'explicit' && this.channelCount === 1) {
            for (let index = 0; index < QUANTUM_FRAMES; index++) {
                const mono = ((this.out.left[index] ?? 0) + (this.out.right[index] ?? 0)) / 2;
                this.out.left[index] = mono;
                this.out.right[index] = mono;
            }
        }
        for (let index = 0; index < QUANTUM_FRAMES; index++) {
            const level = this.gain.valueAtFrame(firstFrame + index);
            this.out.left[index] = (this.out.left[index] ?? 0) * level;
            this.out.right[index] = (this.out.right[index] ?? 0) * level;
        }
    }
}

/** Pass-through tap that remembers every frame rendered through it. */
class FixtureAnalyserNode extends FixtureNode {
    fftSize = 2048;
    smoothingTimeConstant = 0.8;
    private readonly chunks: StereoBlock[] = [];

    protected override transform(): void {
        this.chunks.push({
            left: Float32Array.from(this.out.left),
            right: Float32Array.from(this.out.right),
        });
    }

    stitchedCapture(): StereoBlock {
        const frames = this.chunks.length * QUANTUM_FRAMES;
        const left = new Float32Array(frames);
        const right = new Float32Array(frames);
        for (const [chunkIndex, chunk] of this.chunks.entries()) {
            left.set(chunk.left, chunkIndex * QUANTUM_FRAMES);
            right.set(chunk.right, chunkIndex * QUANTUM_FRAMES);
        }
        return { left, right };
    }
}

/** A started source renders its (looping) buffer; per-channel data is honoured. */
class FixtureBufferSourceNode extends FixtureNode {
    buffer: { getChannelData(channel: number): Float32Array } | null = null;
    override numberOfInputs = 0;
    private started = false;

    start(): void {
        this.started = true;
    }

    stop(): void {
        this.started = false;
    }

    protected override transform(): void {
        if (!this.started || !this.buffer) {
            this.out.left.fill(0);
            this.out.right.fill(0);
            return;
        }
        const left = this.buffer.getChannelData(0);
        const right = this.buffer.getChannelData(1);
        for (let index = 0; index < QUANTUM_FRAMES; index++) {
            this.out.left[index] = left[index % left.length] ?? 0;
            this.out.right[index] = right[index % right.length] ?? 0;
        }
    }
}

class FixtureChannelSplitterNode extends FixtureNode {
    // Output indexing is not modelled; the tap branch is pass-through.
    protected override transform(): void {}
}

class FixtureChannelMergerNode extends FixtureNode {
    protected override transform(): void {
        throw new Error('Four-channel rendering is outside this stereo fixture.');
    }
}

class ListeningFixtureContext {
    readonly sampleRate = SAMPLE_RATE;
    currentTime = 0;
    state = 'running';
    readonly destination = Object.assign(new FixtureGainNode(this), { maxChannelCount: 2 });

    createGain(): FixtureGainNode {
        return new FixtureGainNode(this);
    }

    createAnalyser(): FixtureAnalyserNode {
        return new FixtureAnalyserNode();
    }

    createChannelSplitter(): FixtureChannelSplitterNode {
        return new FixtureChannelSplitterNode();
    }

    createChannelMerger(): FixtureChannelMergerNode {
        return new FixtureChannelMergerNode();
    }

    createBufferSource(): FixtureBufferSourceNode {
        return new FixtureBufferSourceNode();
    }

    /** Renders {@link RENDER_FRAMES} from `firstFrame`, a quantum boundary. */
    async startRendering(firstFrame = 0): Promise<StereoBlock> {
        const left = new Float32Array(RENDER_FRAMES);
        const right = new Float32Array(RENDER_FRAMES);
        for (let offset = 0; offset < RENDER_FRAMES; offset += QUANTUM_FRAMES) {
            const frame = firstFrame + offset;
            this.currentTime = frame / this.sampleRate;
            const block = this.destination.render(frame / QUANTUM_FRAMES);
            left.set(block.left, offset);
            right.set(block.right, offset);
        }
        return { left, right };
    }
}

/** Constant asymmetric signal — a hard-left or hard-right programme. */
function createProgrammeBuffer(left: number, right: number): { getChannelData(channel: number): Float32Array } {
    return {
        getChannelData(channel: number): Float32Array {
            return new Float32Array(QUANTUM_FRAMES).fill(channel === 0 ? left : right);
        },
    };
}

function maxAbs(data: Float32Array): number {
    let peak = 0;
    for (const sample of data) {
        peak = Math.max(peak, Math.abs(sample));
    }
    return peak;
}

type DrivenEngine = {
    context: ListeningFixtureContext;
    /** The real engine contract the one-arg factory returns (not the test-only topology harness). */
    engine: AudioEngine;
    unsubscribe: () => void;
};

function createDrivenEngine(): DrivenEngine {
    const context = new ListeningFixtureContext();
    // The fixture is structurally the BaseAudioContext the engine asks for;
    // this is the same boundary cast every audio fixture here makes.
    const engine = composeWebAudioEngine(matchesFaustModule, context as unknown as AudioContext).engine;
    // Unity fader so observed amplitudes are exact ratios of the programme.
    (engine.masterGainNode as unknown as FixtureGainNode).gain.value = 1;
    // The real ControlRoom sync, named onto this fixture engine — the app
    // wiring passes nothing and gets the singleton; the seam is the sync's own
    // parameter.
    return {
        context,
        engine,
        unsubscribe: syncControlRoomMonitoring((monitoring) => engine.setControlRoomMonitoring(monitoring)),
    };
}

function connectProgrammeBuffer(driven: DrivenEngine, left: number, right: number): void {
    const source = driven.context.createBufferSource();
    source.buffer = createProgrammeBuffer(left, right);
    source.connect(driven.engine.masterGainNode as unknown as FixtureNode);
    source.start();
}

async function executeToggle(action: 'toggleControlRoomMono' | 'toggleControlRoomDim'): Promise<void> {
    const handlers = getControlRoomHandlers();
    // Each action dispatches through its own real handler with its own typed
    // action; a union-keyed lookup would collapse `execute`'s parameter to never.
    if (action === 'toggleControlRoomMono') {
        await handlers.toggleControlRoomMono.execute({ type: 'toggleControlRoomMono' });
    } else {
        await handlers.toggleControlRoomDim.execute({ type: 'toggleControlRoomDim' });
    }
}

function resetMonitoringState(): void {
    controlRoomStore.update((state) =>
        state ? { ...state, monoActive: false, dimActive: false, dimLevel: -20 } : state
    );
}

describe('control room monitoring on the listening path', () => {
    let driven: DrivenEngine;

    beforeEach(() => {
        resetMonitoringState();
        driven = createDrivenEngine();
    });

    it('passes the programme through untouched while both toggles are off', async () => {
        connectProgrammeBuffer(driven, 0.5, 0);

        const output = await driven.context.startRendering();

        expect(maxAbs(output.left)).toBeCloseTo(0.5, 5);
        expect(maxAbs(output.right)).toBeCloseTo(0, 5);
    });

    it('mono folds a hard-left programme to equal channels on the listening output', async () => {
        await executeToggle('toggleControlRoomMono');
        expect(controlRoomStore.value?.monoActive).toBe(true);

        connectProgrammeBuffer(driven, 0.5, 0);

        const output = await driven.context.startRendering();

        // (0.5 + 0) / 2 on every output channel — the mono-compatibility fold.
        expect(maxAbs(output.left)).toBeCloseTo(0.25, 5);
        expect(maxAbs(output.right)).toBeCloseTo(0.25, 5);
    });

    it('dim attenuates the listening feed by the store dim level and nothing else', async () => {
        await executeToggle('toggleControlRoomDim');

        connectProgrammeBuffer(driven, 0.5, 0.25);

        const output = await driven.context.startRendering();

        const dimGain = dbToGain(controlRoomStore.value?.dimLevel ?? 0);
        expect(dimGain).toBeLessThan(1);
        expect(maxAbs(output.left)).toBeCloseTo(0.5 * dimGain, 5);
        expect(maxAbs(output.right)).toBeCloseTo(0.25 * dimGain, 5);
    });

    it('mono and dim compose on the listening output', async () => {
        await executeToggle('toggleControlRoomMono');
        await executeToggle('toggleControlRoomDim');

        connectProgrammeBuffer(driven, 0.5, 0);

        const output = await driven.context.startRendering();

        const dimGain = dbToGain(controlRoomStore.value?.dimLevel ?? 0);
        expect(maxAbs(output.left)).toBeCloseTo(0.25 * dimGain, 5);
        expect(maxAbs(output.right)).toBeCloseTo(0.25 * dimGain, 5);
    });

    it('the programme tap upstream of the insert never sees the monitoring', async () => {
        connectProgrammeBuffer(driven, 0.5, 0);
        await driven.context.startRendering();
        const analyser = driven.engine.masterAnalyser as unknown as FixtureAnalyserNode;
        const before = analyser.stitchedCapture();

        await executeToggle('toggleControlRoomMono');
        await executeToggle('toggleControlRoomDim');
        await driven.context.startRendering();
        const after = analyser.stitchedCapture();

        // The master analyser sits above the insert: the programme it taps —
        // what the meters and every export read — is identical with monitoring
        // fully engaged, while the destination below the insert is not. The
        // second render appended to the capture, so compare window to window.
        expect(after.left.length).toBe(RENDER_FRAMES * 2);
        const afterWindow = { left: after.left.subarray(RENDER_FRAMES), right: after.right.subarray(RENDER_FRAMES) };
        expect(Array.from(afterWindow.left)).toEqual(Array.from(before.left));
        expect(Array.from(afterWindow.right)).toEqual(Array.from(before.right));
    });

    it('follows a dim level the store changes after the subscription exists', async () => {
        await executeToggle('toggleControlRoomDim');
        controlRoomStore.update((state) => (state ? { ...state, dimLevel: -40 } : state));

        connectProgrammeBuffer(driven, 0.5, 0);

        const output = await driven.context.startRendering();

        expect(maxAbs(output.left)).toBeCloseTo(0.5 * dbToGain(-40), 5);
    });

    it('stops following the store once unsubscribed', async () => {
        driven.unsubscribe();
        await executeToggle('toggleControlRoomMono');

        connectProgrammeBuffer(driven, 0.5, 0);

        const output = await driven.context.startRendering();

        expect(maxAbs(output.left)).toBeCloseTo(0.5, 5);
        expect(maxAbs(output.right)).toBeCloseTo(0, 5);
    });

    it('inserts strictly between the master analyser and the destination', () => {
        // Walk the live graph upward from the destination: the single audible
        // feeder chain must be destination <- Main <- dim <- mono <- programme gate <- analyser,
        // and the analyser must hold no direct edge to the destination.
        const mainOutput = driven.context.destination.sources.find(
            (node): node is FixtureGainNode => node instanceof FixtureGainNode && node.gain.value === 1
        );
        const audibleFeeder = mainOutput?.sources[0];
        const monoInsert = audibleFeeder?.sources[0];
        const programmeGate = monoInsert?.sources[0];
        expect(mainOutput).toBe(driven.engine.auditionMainOutput);
        expect(audibleFeeder).toBeInstanceOf(FixtureGainNode);
        expect(monoInsert).toBeInstanceOf(FixtureGainNode);
        expect(programmeGate).toBeInstanceOf(FixtureGainNode);
        expect(programmeGate?.sources).toContain(driven.engine.masterAnalyser);
        expect(driven.engine.audioPreviewOutput).toBe(monoInsert);

        const analyserEdges = (driven.engine.masterAnalyser as unknown as FixtureNode).connectedTo;
        expect(analyserEdges).not.toContain(driven.context.destination);
    });

    it('isolates retained listening from programme, click and input-monitor legs while the upstream tap stays intact', async () => {
        connectProgrammeBuffer(driven, 0.5, 0.25);
        // scheduleClick feeds masterGainNode. inputMonitoring.connectMonitorEdge
        // feeds strip.gainNode, whose ordinary TrackNode output feeds this same
        // master leg. Drive those legs with exact prerecorded samples: no mic
        // permission, capture acquisition or physical-input claim is involved.
        connectProgrammeBuffer(driven, 0.125, 0.125);
        const monitorStrip = driven.context.createGain();
        monitorStrip.connect(driven.engine.masterGainNode as unknown as FixtureNode);
        const input = driven.context.createBufferSource();
        input.buffer = createProgrammeBuffer(0.25, -0.125);
        input.connect(monitorStrip);
        input.start();
        const intent = driven.engine.beginExclusiveAudioPreviewIntent();
        const retained = driven.context.createBufferSource();
        retained.buffer = createProgrammeBuffer(0.125, -0.0625);
        retained.connect(driven.engine.audioPreviewOutput as unknown as FixtureNode);
        retained.start();
        const output = await driven.context.startRendering();
        expect(Array.from(output.left)).toEqual(Array(RENDER_FRAMES).fill(0.125));
        expect(Array.from(output.right)).toEqual(Array(RENDER_FRAMES).fill(-0.0625));
        const upstream = (driven.engine.masterAnalyser as unknown as FixtureAnalyserNode).stitchedCapture();
        expect(Array.from(upstream.left)).toEqual(Array(RENDER_FRAMES).fill(0.875));
        expect(Array.from(upstream.right)).toEqual(Array(RENDER_FRAMES).fill(0.25));
        retained.stop();
        intent.release();
    });

    it('closes the programme on the first frame an exclusive audition renders when currentTime sits above its frame', async () => {
        // The frame a suspended context resumed on in the browser case; its quotient's product is above it.
        const frame = 198_400;
        driven.context.currentTime = frame / SAMPLE_RATE;
        expect(driven.context.currentTime * SAMPLE_RATE).toBeGreaterThan(frame);
        connectProgrammeBuffer(driven, 0.5, 0.25);
        const intent = driven.engine.beginExclusiveAudioPreviewIntent();
        const retained = driven.context.createBufferSource();
        retained.buffer = createProgrammeBuffer(0.125, -0.0625);
        retained.connect(driven.engine.audioPreviewOutput as unknown as FixtureNode);
        retained.start();
        const output = await driven.context.startRendering(frame);
        expect(Array.from(output.left)).toEqual(Array(RENDER_FRAMES).fill(0.125));
        expect(Array.from(output.right)).toEqual(Array(RENDER_FRAMES).fill(-0.0625));
        retained.stop();
        intent.release();
    });

    it('reopens the programme on the first frame rendered after the audition ends when currentTime sits above its frame', async () => {
        connectProgrammeBuffer(driven, 0.5, 0.25);
        const intent = driven.engine.beginExclusiveAudioPreviewIntent();
        const frame = 198_400;
        driven.context.currentTime = frame / SAMPLE_RATE;
        intent.release();
        driven.engine.setAudioPreviewProgrammeSuppressed(false);
        const output = await driven.context.startRendering(frame);
        expect(Array.from(output.left)).toEqual(Array(RENDER_FRAMES).fill(0.5));
        expect(Array.from(output.right)).toEqual(Array(RENDER_FRAMES).fill(0.25));
    });

    it('restores current mono, dim and master settings rather than an acquisition snapshot', async () => {
        connectProgrammeBuffer(driven, 0.5, 0.25);
        const intent = driven.engine.beginExclusiveAudioPreviewIntent();
        await executeToggle('toggleControlRoomMono');
        await executeToggle('toggleControlRoomDim');
        driven.engine.setMasterGain(0.5);
        intent.release();
        driven.engine.setAudioPreviewProgrammeSuppressed(false);
        const output = await driven.context.startRendering();
        const expected = ((0.5 + 0.25) / 2) * 0.5 * dbToGain(-20);
        expect(maxAbs(output.left)).toBeCloseTo(expected, 5);
        expect(maxAbs(output.right)).toBeCloseTo(expected, 5);
        expect(controlRoomStore.value).toMatchObject({ monoActive: true, dimActive: true });
        expect(driven.engine.getMasterGain()).toBe(0.5);
    });
});
