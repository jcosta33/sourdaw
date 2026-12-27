import { beforeEach, describe, expect, it, vi } from 'vitest';

import { adjustmentLayerStore, trackStore, type Track } from '#/modules/Arrangement/stores';
import * as synthVoices from '#/modules/Synth/useCases';
import { gainToDb } from '#/utils/audioLevelLaw';

import { registeredParameterChase } from '../../../ports/registeredParameterChase';
import { builtinSynthVoice } from '../../scheduling/builtinSynthVoice';
import { renderTrackSubgraphOffline } from '../renderTrackSubgraphOffline';

// The voices this spec's notes sound through, as the composition root registers them.
builtinSynthVoice.configure(synthVoices);

const SAMPLE_RATE = 44_100;
const TEMPO = 120;

/** The project's default stored fader — the value every new track carries. */
const STORED_GAIN = 0.8;

// ---------------------------------------------------------------------------
// Level harness
//
// What is under test is a *level* defect: a frozen take that replays at the
// wrong amplitude and the wrong stereo image. So the assertions are amplitudes.
// Nodes record what they are connected to and what value they carry, and
// `measureLevel` walks the graph the production strip builder actually wired,
// multiplying gains and applying the WebAudio panning law along the way. The
// result is the linear gain a unit-amplitude signal entering at one node
// arrives at the destination with.
// ---------------------------------------------------------------------------

type HarnessNode = {
    __outputs: HarnessNode[];
    __gain?: { value: number };
    __pan?: { value: number };
    connect: (destination: unknown) => unknown;
    disconnect: (destination?: unknown) => void;
    numberOfInputs: number;
};

/** Amplitude travelling through the graph. `mono` until a panner splits it. */
type Signal = { left: number; right: number; mono: boolean };

/**
 * WebAudio's `StereoPannerNode` law, written out from the specification.
 *
 * Not approximated: the pan half of this file rests on the fact that applying
 * the law twice differs from applying it once, and a linear stand-in would hide
 * exactly the error being asserted. The mono and stereo branches differ, which
 * is why a print is modelled as mono-in and its replay as stereo-in.
 */
function applyPanLaw(signal: Signal, pan: number): Signal {
    if (signal.mono) {
        const x = ((pan + 1) / 2) * (Math.PI / 2);
        return { left: signal.left * Math.cos(x), right: signal.left * Math.sin(x), mono: false };
    }

    if (pan <= 0) {
        const x = (pan + 1) * (Math.PI / 2);
        return {
            left: signal.left + signal.right * Math.cos(x),
            right: signal.right * Math.sin(x),
            mono: false,
        };
    }

    const x = pan * (Math.PI / 2);
    return {
        left: signal.left * Math.cos(x),
        right: signal.right + signal.left * Math.sin(x),
        mono: false,
    };
}

function isHarnessNode(value: unknown): value is HarnessNode {
    return typeof value === 'object' && value !== null && '__outputs' in value;
}

type MeasureLevelInput = {
    from: HarnessNode;
    destination: HarnessNode;
    /** False models a stereo source, such as an already-printed buffer. */
    mono?: boolean;
};

/**
 * Linear gain from `from` to `destination`, summed over every path.
 *
 * The visited set is per-path rather than global, so a node genuinely reachable
 * by two routes contributes twice — what a summing bus does — while a cycle
 * still terminates.
 */
function measureLevel({ from, destination, mono = true }: MeasureLevelInput): Signal {
    const total: Signal = { left: 0, right: 0, mono: false };
    /** Paths that arrived. A measurement of zero is a real answer; no path at all is a broken harness. */
    const arrivals: Signal[] = [];

    function walk(node: HarnessNode, signal: Signal, path: ReadonlySet<HarnessNode>): void {
        if (path.has(node)) {
            return;
        }

        // A signal connected *into* a node is processed by that node, so the
        // entry node's own gain and pan count. Measuring from the fader node —
        // the frozen buffer's replay path runs through it — has to include the
        // fader.
        let next = signal;
        if (node.__gain) {
            next = { ...next, left: next.left * node.__gain.value, right: next.right * node.__gain.value };
        }
        if (node.__pan) {
            next = applyPanLaw(next, node.__pan.value);
        }

        if (node === destination) {
            total.left += next.left;
            total.right += next.right;
            arrivals.push(next);
            return;
        }

        const nextPath = new Set(path);
        nextPath.add(node);
        for (const output of node.__outputs) {
            walk(output, next, nextPath);
        }
    }

    walk(from, { left: 1, right: 1, mono }, new Set());
    if (arrivals.length === 0) {
        throw new Error('No path from the measured node reached the destination');
    }
    return total;
}

function createHarnessNode(): HarnessNode {
    const node: HarnessNode = {
        __outputs: [],
        connect: (destination: unknown) => {
            if (isHarnessNode(destination)) {
                node.__outputs.push(destination);
            }
            return destination;
        },
        disconnect: (destination?: unknown) => {
            if (destination === undefined) {
                node.__outputs.length = 0;
                return;
            }
            for (let index = node.__outputs.length - 1; index >= 0; index -= 1) {
                if (node.__outputs[index] === destination) {
                    node.__outputs.splice(index, 1);
                }
            }
        },
        numberOfInputs: 1,
    };
    return node;
}

/** Attach an AudioParam-shaped surface backed by the value the walk reads. */
function withParam(node: HarnessNode, name: string, backing: { value: number }): HarnessNode {
    return Object.assign(node, {
        [name]: Object.assign(backing, {
            setValueAtTime: vi.fn(),
            setTargetAtTime: vi.fn(),
            linearRampToValueAtTime: vi.fn(),
            exponentialRampToValueAtTime: vi.fn(),
            cancelScheduledValues: vi.fn(),
        }),
    });
}

const contexts: LevelHarnessContext[] = [];

/** A buffer source the harness handed out; `buffer` is what names it one. */
type HarnessBufferSource = HarnessNode & { buffer: unknown };

class LevelHarnessContext {
    readonly destination: HarnessNode = createHarnessNode();
    /** Every buffer source the render created, in creation order. */
    readonly bufferSources: HarnessBufferSource[] = [];
    currentTime = 0;

    constructor(
        readonly numberOfChannels: number,
        readonly length: number,
        readonly sampleRate: number
    ) {
        contexts.push(this);
    }

    createGain(): HarnessNode {
        const node = createHarnessNode();
        node.__gain = { value: 1 };
        return withParam(node, 'gain', node.__gain);
    }

    createStereoPanner(): HarnessNode {
        const node = createHarnessNode();
        node.__pan = { value: 0 };
        return withParam(node, 'pan', node.__pan);
    }

    createDelay(): HarnessNode {
        return withParam(createHarnessNode(), 'delayTime', { value: 0 });
    }

    createBufferSource(): HarnessBufferSource {
        const node = withParam(createHarnessNode(), 'playbackRate', { value: 1 });
        const source = Object.assign(node, { buffer: null, start: vi.fn(), stop: vi.fn() });
        this.bufferSources.push(source);
        return source;
    }

    createOscillator(): HarnessNode {
        const node = withParam(createHarnessNode(), 'frequency', { value: 440 });
        return Object.assign(node, { type: 'sine', start: vi.fn(), stop: vi.fn() });
    }

    suspend(): Promise<void> {
        return Promise.resolve();
    }

    resume(): Promise<void> {
        return Promise.resolve();
    }

    startRendering(): Promise<AudioBuffer> {
        return Promise.resolve({
            duration: this.length / this.sampleRate,
            length: this.length,
            numberOfChannels: 2,
            sampleRate: this.sampleRate,
            getChannelData: () => new Float32Array(this.length),
        } as unknown as AudioBuffer);
    }
}

const mocks = vi.hoisted(() => ({
    buildDeviceChain: vi.fn(),
    getAudioContext: vi.fn(() => ({ sampleRate: 44_100 })),
    builtStrips: [] as unknown[],
}));

vi.mock('../../buildDeviceChain', () => ({ buildDeviceChain: mocks.buildDeviceChain }));
vi.mock('../../engineAccess/getAudioContext', () => ({ getAudioContext: mocks.getAudioContext }));

// The real strip builder runs — the values under test are the ones it computes.
// This only keeps a handle on the strips so their nodes can be measured.
vi.mock('../createOfflineTrackStrip', async (importOriginal) => {
    const original = await importOriginal<typeof import('../createOfflineTrackStrip')>();
    return {
        createOfflineTrackStrip: async (
            ...args: Parameters<typeof original.createOfflineTrackStrip>
        ): ReturnType<typeof original.createOfflineTrackStrip> => {
            const strip = await original.createOfflineTrackStrip(...args);
            mocks.builtStrips.push(strip);
            return strip;
        },
    };
});

function makeTrack(overrides: Partial<Track> = {}): Track {
    return {
        id: 'track-1',
        name: 'Track 1',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: STORED_GAIN,
        pan: 0,
        color: '#ff0000',
        clips: [],
        devices: [],
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
        ...overrides,
    };
}

type StripNodes = {
    inputNode: HarnessNode;
    preFaderTap: HarnessNode;
    faderNode: HarnessNode;
};

type RenderedStrip = StripNodes & {
    destination: HarnessNode;
    /** Every buffer source the render created, in creation order. */
    bufferSources: HarnessBufferSource[];
    /** Every strip the render built, in `renderTracks` order. */
    strips: StripNodes[];
};

type RunRenderInput = {
    track: Track;
    targetMixer?: 'bake' | 'keepLive';
    includeAutomation?: boolean;
    includeSends?: boolean;
    printTrackIds?: string[];
    /** Further tracks of the same subgraph, rendered after the target. */
    extraTracks?: Track[];
};

/** Render one track and hand back the strip and destination the render used. */
async function runRender({
    track,
    targetMixer,
    includeAutomation,
    includeSends,
    printTrackIds,
    extraTracks = [],
}: RunRenderInput): Promise<RenderedStrip> {
    const renderTracks = [track, ...extraTracks];
    mocks.builtStrips.length = 0;
    contexts.length = 0;
    trackStore.set({ tracks: renderTracks, selectedTrackId: null });
    await renderTrackSubgraphOffline({
        targetTrackId: track.id,
        renderTracks,
        printTrackIds,
        startBeat: 0,
        endBeat: 4,
        targetMixer,
        includeAutomation,
        includeSends,
    });
    const strip = mocks.builtStrips[0] as StripNodes | undefined;
    const context = contexts[0];
    if (!strip || !context) {
        throw new Error('The render built no strip for the target track');
    }
    const strips = mocks.builtStrips.map((built) => {
        const nodes = built as StripNodes;
        return { inputNode: nodes.inputNode, preFaderTap: nodes.preFaderTap, faderNode: nodes.faderNode };
    });
    return {
        inputNode: strip.inputNode,
        preFaderTap: strip.preFaderTap,
        faderNode: strip.faderNode,
        destination: context.destination,
        bufferSources: context.bufferSources,
        strips,
    };
}

/**
 * Freeze prints the target strip's output and both playback paths replay that
 * buffer through the very same fader and panner, attached at `preFaderTap` —
 * live and offline alike (#4591), so its pre-fader sends keep their feed. And
 * whatever the print carries of the fader and the pan position is applied a
 * second time on the way out.
 */
describe('frozen print / replay mixer parity', () => {
    beforeEach(async () => {
        vi.clearAllMocks();
        mocks.builtStrips.length = 0;
        contexts.length = 0;
        vi.stubGlobal('OfflineAudioContext', LevelHarnessContext);
        mocks.getAudioContext.mockReturnValue({ sampleRate: SAMPLE_RATE });
        mocks.buildDeviceChain.mockImplementation(
            (_ctx: unknown, _devices: unknown, input: HarnessNode, output: HarnessNode) => {
                // An empty chain is a pass-through, as the real builder leaves
                // it. Without this the strip has no signal path and every
                // measurement would read zero.
                input.connect(output);
                return [];
            }
        );

        const { configureOfflineMidiEventProjection } = await import('../../configureOfflineMidiEventProjection');
        const { configureOfflinePpqEndpointProjection } = await import('../../configureOfflinePpqEndpointProjection');
        const { configureOfflineYeastMidiProcessing } = await import('../../configureOfflineYeastMidiProcessing');
        configureOfflinePpqEndpointProjection({
            resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
            project: ({ startPpq, endPpq, defaultTempo, sampleRate }) => {
                const startSamples = Math.round((startPpq / defaultTempo) * 60 * sampleRate);
                const endSamples = Math.round((endPpq / defaultTempo) * 60 * sampleRate);
                return {
                    startSamples,
                    endSamples,
                    durationSamples: endSamples - startSamples,
                    startSeconds: startSamples / sampleRate,
                    endSeconds: endSamples / sampleRate,
                    durationSeconds: (endSamples - startSamples) / sampleRate,
                };
            },
        });
        registeredParameterChase.fill(() => []);
        configureOfflineMidiEventProjection({
            createProjector: () => (input) => input.events,
            selectProbability: () => true,
            createChordPitchProjector: () => (input) => input.pitch,
            evaluateAutomationValue: () => 0,
        });
        configureOfflineYeastMidiProcessing({ createProcessor: () => () => [] });

        const { midiStore } = await import('#/modules/MIDI/stores');
        const { transportStore } = await import('#/modules/Transport/stores');
        transportStore.set({ ...transportStore.value!, tempo: TEMPO });
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
    });

    it('applies the stored fader exactly once across printing and replaying a take', async () => {
        const print = await runRender({ track: makeTrack(), targetMixer: 'keepLive' });
        const printed = measureLevel({ from: print.preFaderTap, destination: print.destination });

        const replay = await runRender({
            track: makeTrack({
                frozen: true,
                frozenBufferId: 'freeze-1',
                freezeState: { status: 'frozen', frozenBufferId: 'freeze-1' },
            }),
        });
        // The print is a stereo buffer by the time it is replayed.
        const replayed = measureLevel({ from: replay.faderNode, destination: replay.destination, mono: false });

        // A take that was never frozen reaches the same destination through one
        // fader. That is the level the frozen one has to match.
        const unfrozen = await runRender({ track: makeTrack() });
        const reference = measureLevel({ from: unfrozen.preFaderTap, destination: unfrozen.destination });

        const totalLeft = printed.left * replayed.left;
        expect(gainToDb(totalLeft)).toBeCloseTo(gainToDb(reference.left), 4);
    });

    it('prints a centred image so the stored pan is imposed once, at replay', async () => {
        const print = await runRender({ track: makeTrack({ pan: 25 }), targetMixer: 'keepLive' });
        const printed = measureLevel({ from: print.preFaderTap, destination: print.destination });

        // Nothing about the stored pan belongs in the buffer: the panner that
        // imposes it is still in front of the buffer at replay.
        expect(gainToDb(printed.right) - gainToDb(printed.left)).toBeCloseTo(0, 4);
    });

    // #4591 — live attaches the frozen buffer to the strip's pre-fader tap
    // (scheduleFrozenTrack), so its pre-fader sends keep feeding their buses.
    // An offline graph that attaches the buffer downstream of the tap starves
    // every such bus — and, the track being muted, erases it from the export
    // while the monitor still plays the return.
    it('feeds a bus from a frozen take at the pre-fader tap, as live replay does', async () => {
        // The buffer a replay reads, seeded the way a completed freeze leaves it.
        const { audioBufferCache } = await import('../../../stores/audioBufferCache');
        const frozenBuffer = {
            duration: 2,
            length: 2 * SAMPLE_RATE,
            numberOfChannels: 1,
            sampleRate: SAMPLE_RATE,
            getChannelData: () => new Float32Array(2 * SAMPLE_RATE),
        } as unknown as AudioBuffer;
        audioBufferCache.set('freeze-1', frozenBuffer);

        const replay = await runRender({
            track: makeTrack({
                frozen: true,
                frozenBufferId: 'freeze-1',
                freezeState: { status: 'frozen', frozenBufferId: 'freeze-1' },
                sends: [{ busId: 'bus-1', level: 1, preFader: true }],
            }),
            extraTracks: [makeTrack({ id: 'bus-1', kind: 'bus' })],
        });

        const source = replay.bufferSources.find((candidate) => candidate.buffer);
        if (!source) {
            throw new Error('The render scheduled no frozen buffer source');
        }
        // The buffer enters where its source connected; a unit signal there
        // must reach the bus input at the send level — the level live delivers
        // by attaching the buffer to the strip's pre-fader tap. The printed
        // take is stereo by replay time.
        const entry = source.__outputs[0]!;
        const toBus = measureLevel({ from: entry, destination: replay.strips[1]!.inputNode, mono: false });
        expect(toBus.left).toBeCloseTo(1, 4);
        expect(toBus.right).toBeCloseTo(1, 4);
    });

    it.each([
        { label: 'pre-fader', preFader: true, expectedLiveLevel: 1.0 },
        { label: 'post-fader', preFader: false, expectedLiveLevel: 0.75 },
    ])(
        'keeps a $label send live across freeze print and replay so it is not doubled',
        async ({ preFader, expectedLiveLevel }) => {
            const bus = makeTrack({ id: 'bus-1', kind: 'bus', gain: 1 });
            const track = makeTrack({
                gain: 0.5,
                pan: 0,
                sends: [{ busId: bus.id, level: 0.5, preFader }],
            });

            // Freeze omits the target's sends and excludes return buses from printTrackIds/renderTracks.
            const print = await runRender({
                track,
                targetMixer: 'keepLive',
                includeSends: false,
                printTrackIds: [],
            });
            const printed = measureLevel({ from: print.preFaderTap, destination: print.destination });

            // Even if a caller leaves the return bus in renderTracks/printTrackIds,
            // includeSends: false must keep the target from feeding it during the freeze print.
            const printWithBus = await runRender({
                track,
                targetMixer: 'keepLive',
                includeSends: false,
                printTrackIds: [bus.id],
                extraTracks: [bus],
            });
            expect(() =>
                measureLevel({ from: printWithBus.preFaderTap, destination: printWithBus.strips[1]!.inputNode })
            ).toThrow('No path from the measured node reached the destination');
            const printedWithBus = measureLevel({
                from: printWithBus.preFaderTap,
                destination: printWithBus.destination,
            });
            expect(gainToDb(printedWithBus.left)).toBeCloseTo(gainToDb(printed.left), 4);

            // Replay attaches the stereo frozen buffer at preFaderTap, feeding both the track fader and the live send.
            const { audioBufferCache } = await import('../../../stores/audioBufferCache');
            const frozenBuffer = {
                duration: 2,
                length: 2 * SAMPLE_RATE,
                numberOfChannels: 2,
                sampleRate: SAMPLE_RATE,
                getChannelData: () => new Float32Array(2 * SAMPLE_RATE),
            } as unknown as AudioBuffer;
            audioBufferCache.set('freeze-1', frozenBuffer);

            const replay = await runRender({
                track: {
                    ...track,
                    frozen: true,
                    frozenBufferId: 'freeze-1',
                    freezeState: { status: 'frozen', frozenBufferId: 'freeze-1' },
                },
                printTrackIds: [bus.id],
                extraTracks: [bus],
            });
            const source = replay.bufferSources.find((candidate) => candidate.buffer);
            if (!source) {
                throw new Error('The render scheduled no frozen buffer source');
            }
            const entry = source.__outputs[0]!;
            const replayed = measureLevel({
                from: entry,
                destination: replay.destination,
                mono: false,
            });
            expect(replayed.left).toBeCloseTo(expectedLiveLevel, 4);
            expect(replayed.right).toBeCloseTo(expectedLiveLevel, 4);

            const unfrozen = await runRender({
                track,
                printTrackIds: [bus.id],
                extraTracks: [bus],
            });
            const reference = measureLevel({ from: unfrozen.preFaderTap, destination: unfrozen.destination });

            expect(gainToDb(printed.left * replayed.left)).toBeCloseTo(gainToDb(reference.left), 4);
            expect(gainToDb(printed.right * replayed.right)).toBeCloseTo(gainToDb(reference.right), 4);
            expect(gainToDb(printedWithBus.left * replayed.left)).toBeCloseTo(gainToDb(reference.left), 4);
            expect(gainToDb(printedWithBus.right * replayed.right)).toBeCloseTo(gainToDb(reference.right), 4);
        }
    );

    it('prints at unity and centre when targetMixer is bake and includeAutomation is false (#9015)', async () => {
        const track = makeTrack({ gain: 0.6, pan: -25 });
        const print = await runRender({ track, targetMixer: 'bake', includeAutomation: false });
        const printed = measureLevel({ from: print.preFaderTap, destination: print.destination });

        const keepLive = await runRender({ track, targetMixer: 'keepLive' });
        const expected = measureLevel({ from: keepLive.preFaderTap, destination: keepLive.destination });

        // Destination track keeps gain 0.6 and pan -25 live, so the print must match
        // unity (1.0) and centre (0) rather than neutral gain (0.8 = -1.94 dB).
        expect(gainToDb(printed.left)).toBeCloseTo(gainToDb(expected.left), 4);
        expect(gainToDb(printed.right)).toBeCloseTo(gainToDb(expected.right), 4);
        expect(gainToDb(printed.right) - gainToDb(printed.left)).toBeCloseTo(0, 4);
        expect(printed.left).toBeCloseTo(Math.SQRT1_2, 4);
    });

    it('skips target adjustment layers when targetMixer is bake and includeAutomation is false (#9015)', async () => {
        const track = makeTrack({ gain: 0.6, pan: -25 });
        adjustmentLayerStore.set({ layers: [] });
        const baselineBake = await runRender({ track, targetMixer: 'bake', includeAutomation: true });
        const baselineLevel = measureLevel({ from: baselineBake.preFaderTap, destination: baselineBake.destination });

        adjustmentLayerStore.set({
            layers: [
                {
                    id: 'layer-1',
                    name: 'Lift',
                    effectType: 'volume',
                    parameters: [{ name: 'Gain', value: 6, min: -24, max: 24, unit: 'dB' }],
                    affectedTrackIds: [track.id],
                    insertionIndex: 0,
                    regions: [],
                    enabled: true,
                    mix: 1,
                    color: '#ff0000',
                },
            ],
        });
        try {
            // Control: with includeAutomation=true the +6 dB layer genuinely reaches the target track.
            const bakedWithLayer = await runRender({ track, targetMixer: 'bake', includeAutomation: true });
            const bakedLevel = measureLevel({
                from: bakedWithLayer.preFaderTap,
                destination: bakedWithLayer.destination,
            });
            expect(gainToDb(bakedLevel.left) - gainToDb(baselineLevel.left)).toBeCloseTo(6, 4);

            // Subject: with includeAutomation=false the +6 dB layer stays live on replay,
            // so the print remains at unity (Math.SQRT1_2 mono-to-stereo centre).
            const print = await runRender({ track, targetMixer: 'bake', includeAutomation: false });
            const printed = measureLevel({ from: print.preFaderTap, destination: print.destination });
            expect(printed.left).toBeCloseTo(Math.SQRT1_2, 4);
            expect(printed.right).toBeCloseTo(Math.SQRT1_2, 4);
        } finally {
            adjustmentLayerStore.set({ layers: [] });
        }
    });
});
