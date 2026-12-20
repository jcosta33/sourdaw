/**
 * A fake AudioContext that records how many connections arrive at each input
 * of every AudioNode a real builder created. Structural tests use it to prove
 * offline graphs never ask Chromium to sum more than two incoming connections
 * on one input — above two its set iteration order makes float sums vary.
 */

import { vi } from 'vitest';

export type FanInParam = {
    value: number;
    setValueAtTime: (value: number, time: number) => void;
    linearRampToValueAtTime: (value: number, time: number) => void;
    exponentialRampToValueAtTime: (value: number, time: number) => void;
    setTargetAtTime: (value: number, time: number, timeConstant: number) => void;
    setValueCurveAtTime: (values: Float32Array, time: number, duration: number) => void;
    cancelScheduledValues: (time: number) => void;
    cancelAndHoldAtTime: (time: number) => void;
};

type OutgoingConnection = {
    destination: FanInNode;
    outputIndex: number;
    inputIndex: number;
};

export type FanInNode = {
    kind: string;
    id: number;
    numberOfInputs: number;
    numberOfOutputs: number;
    inputs: FanInNode[][];
    outgoing: OutgoingConnection[];
    connect: (destination: FanInNode | FanInParam, outputIndex?: number, inputIndex?: number) => FanInNode | FanInParam;
    disconnect: (destination?: FanInNode, outputIndex?: number, inputIndex?: number) => void;
    [key: string]: any;
};

export type OverfullInput = { node: FanInNode; inputIndex: number; sources: FanInNode[] };

function createParam(initial: number): FanInParam {
    return {
        value: initial,
        setValueAtTime: () => {},
        linearRampToValueAtTime: () => {},
        exponentialRampToValueAtTime: () => {},
        setTargetAtTime: () => {},
        setValueCurveAtTime: () => {},
        cancelScheduledValues: () => {},
        cancelAndHoldAtTime: () => {},
    };
}

function isFanInNode(value: unknown): value is FanInNode {
    return typeof value === 'object' && value !== null && Array.isArray((value as FanInNode).inputs);
}

/** Every input of every node with more than two incoming connections. */
export function overfullInputs(nodes: readonly FanInNode[]): OverfullInput[] {
    const overfull: OverfullInput[] = [];
    for (const node of nodes) {
        for (let inputIndex = 0; inputIndex < node.inputs.length; inputIndex++) {
            const sources = node.inputs[inputIndex]!;
            if (sources.length > 2) {
                overfull.push({ node, inputIndex, sources });
            }
        }
    }
    return overfull;
}

export class FakeAudioBuffer {
    public readonly numberOfChannels: number;
    public readonly length: number;
    public readonly sampleRate: number;
    public readonly duration: number;
    private readonly channels: Float32Array[];

    constructor(options: { numberOfChannels?: number; length: number; sampleRate: number }) {
        this.numberOfChannels = options.numberOfChannels ?? 1;
        this.length = options.length;
        this.sampleRate = options.sampleRate;
        this.duration = options.length / options.sampleRate;
        this.channels = Array.from({ length: this.numberOfChannels }, () => new Float32Array(this.length));
    }

    getChannelData(channel: number): Float32Array {
        return this.channels[channel]!;
    }

    copyFromChannel(destination: Float32Array, channelNumber: number, startInChannel = 0): void {
        const source = this.getChannelData(channelNumber);
        destination.set(source.subarray(startInChannel, startInChannel + destination.length));
    }

    copyToChannel(source: Float32Array, channelNumber: number, startInChannel = 0): void {
        this.getChannelData(channelNumber).set(source, startInChannel);
    }
}

export type FanInGraph = {
    ctx: BaseAudioContext;
    nodes: FanInNode[];
    /** Constructed through the fake global AudioWorkletNode, for a source device. */
    createAudioWorkletNode: (options?: { numberOfInputs?: number }) => FanInNode;
    /** Constructed through the fake global StereoPannerNode, e.g. by the synth. */
    createStereoPannerNode: (pan?: number) => FanInNode;
    /** Make `ctx` pass `isOfflineAudioContext(ctx)`. */
    markOffline: () => BaseAudioContext;
    /** Install the globals real builders construct directly (not through ctx). */
    installGlobals: () => void;
};

export function createFanInAudioContext(): FanInGraph {
    const nodes: FanInNode[] = [];
    let nextId = 0;
    let ctxRef: any = null;

    function makeNode(kind: string, initial: Record<string, any> = {}): FanInNode {
        const node: FanInNode = {
            kind,
            id: nextId++,
            numberOfInputs: 1,
            numberOfOutputs: 1,
            inputs: [],
            outgoing: [],
            connect(destination, _outputIndex = 0, inputIndex = 0) {
                if (isFanInNode(destination)) {
                    while (destination.inputs.length <= inputIndex) {
                        destination.inputs.push([]);
                    }
                    destination.inputs[inputIndex]!.push(node);
                    node.outgoing.push({ destination, outputIndex: _outputIndex, inputIndex });
                }
                return destination;
            },
            disconnect(destination, outputIndex, inputIndex) {
                for (const connection of [...node.outgoing]) {
                    if (destination !== undefined && connection.destination !== destination) {
                        continue;
                    }
                    if (outputIndex !== undefined && connection.outputIndex !== outputIndex) {
                        continue;
                    }
                    if (inputIndex !== undefined && connection.inputIndex !== inputIndex) {
                        continue;
                    }
                    const port = connection.destination.inputs[connection.inputIndex];
                    if (port) {
                        const position = port.indexOf(node);
                        if (position >= 0) {
                            port.splice(position, 1);
                        }
                    }
                    node.outgoing.splice(node.outgoing.indexOf(connection), 1);
                }
            },
            ...initial,
        };
        nodes.push(node);
        node.context = ctxRef;
        return node;
    }

    function makeAudioBuffer(channels: number, length: number, sampleRate: number): FakeAudioBuffer {
        return new FakeAudioBuffer({ numberOfChannels: channels, length, sampleRate });
    }

    const ctx: any = {
        sampleRate: 48000,
        currentTime: 0,
        state: 'running',
        destination: makeNode('destination', { numberOfInputs: 1 }),
        createGain: () => makeNode('gain', { gain: createParam(1) }),
        createBiquadFilter: () =>
            makeNode('biquad', {
                type: 'lowpass',
                frequency: createParam(350),
                Q: createParam(1),
                gain: createParam(0),
                detune: createParam(0),
                getFrequencyResponse: () => {},
            }),
        createOscillator: () =>
            makeNode('oscillator', {
                type: 'sine',
                frequency: createParam(440),
                detune: createParam(0),
                start: () => {},
                stop: () => {},
                setPeriodicWave: () => {},
                onended: null,
            }),
        createBufferSource: () =>
            makeNode('buffer-source', {
                buffer: null,
                playbackRate: createParam(1),
                detune: createParam(0),
                loop: false,
                loopStart: 0,
                loopEnd: 0,
                start: () => {},
                stop: () => {},
                onended: null,
            }),
        createDelay: () => makeNode('delay', { delayTime: createParam(0) }),
        createWaveShaper: () => makeNode('wave-shaper', { curve: null, oversample: 'none' }),
        createConstantSource: () =>
            makeNode('constant-source', {
                offset: createParam(1),
                start: () => {},
                stop: () => {},
            }),
        createStereoPanner: () => makeNode('stereo-panner', { pan: createParam(0) }),
        createDynamicsCompressor: () =>
            makeNode('compressor', {
                threshold: createParam(-24),
                knee: createParam(30),
                ratio: createParam(12),
                attack: createParam(0.003),
                release: createParam(0.25),
                reduction: 0,
            }),
        createChannelSplitter: (numberOfOutputs = 2) =>
            makeNode('channel-splitter', { numberOfInputs: 1, numberOfOutputs }),
        createChannelMerger: (numberOfInputs = 2) => makeNode('channel-merger', { numberOfInputs, numberOfOutputs: 1 }),
        createConvolver: () => makeNode('convolver', { buffer: null, normalize: true }),
        createAnalyser: () =>
            makeNode('analyser', {
                frequencyBinCount: 1024,
                fftSize: 2048,
                minDecibels: -100,
                maxDecibels: -30,
                smoothingTimeConstant: 0.8,
                getByteTimeDomainData: () => {},
                getFloatTimeDomainData: () => {},
                getFloatFrequencyData: () => {},
                getByteFrequencyData: () => {},
            }),
        createBuffer: makeAudioBuffer,
        createIIRFilter: () => makeNode('iir-filter'),
        createPeriodicWave: () => ({}),
        decodeAudioData: async () => makeAudioBuffer(2, 1024, 48000),
        addEventListener: () => {},
        removeEventListener: () => {},
        resume: async () => {},
        suspend: async () => {},
        close: async () => {},
    };
    ctxRef = ctx;

    function createStereoPannerNode(pan = 0): FanInNode {
        const node = ctx.createStereoPanner() as FanInNode;
        node.pan.value = pan;
        return node;
    }

    function createAudioWorkletNode(options?: { numberOfInputs?: number }): FanInNode {
        const node = makeNode('audio-worklet', {
            numberOfInputs: options?.numberOfInputs ?? 1,
            numberOfOutputs: 1,
            parameters: new Map(),
            port: { postMessage: () => {}, onmessage: null, close: () => {} },
            onprocessorerror: null,
        });
        node.context = ctx;
        Object.setPrototypeOf(node, AudioWorkletNodeFake.prototype);
        return node;
    }

    let WorkletClass: any;
    class AudioWorkletNodeFake {
        constructor(_context: BaseAudioContext, _name: string, options?: { numberOfInputs?: number }) {
            return createAudioWorkletNode(options);
        }
    }
    WorkletClass = AudioWorkletNodeFake;

    const graph: FanInGraph = {
        ctx,
        nodes,
        createAudioWorkletNode,
        createStereoPannerNode,
        markOffline() {
            const Offline = (globalThis as any).OfflineAudioContext as { prototype: object } | undefined;
            if (!Offline) {
                throw new Error('markOffline requires the global OfflineAudioContext from setupTests');
            }
            Object.setPrototypeOf(ctx, Offline.prototype);
            return ctx as BaseAudioContext;
        },
        installGlobals() {
            class StereoPannerNodeFake {
                constructor(_context: BaseAudioContext, options?: { pan?: number }) {
                    const node = createStereoPannerNode(options?.pan ?? 0);
                    Object.setPrototypeOf(node, StereoPannerNodeFake.prototype);
                    return node;
                }
            }
            vi.stubGlobal('AudioBuffer', FakeAudioBuffer);
            vi.stubGlobal('StereoPannerNode', StereoPannerNodeFake);
            vi.stubGlobal('AudioWorkletNode', WorkletClass);
        },
    };
    return graph;
}
