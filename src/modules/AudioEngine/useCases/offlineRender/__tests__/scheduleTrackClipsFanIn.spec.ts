import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    createFanInAudioContext,
    type FanInGraph,
    type FanInNode,
    overfullInputs,
} from '#/helpers/__tests__/audioGraphFanIn.mock';
import { createTrack } from '#/modules/Arrangement/useCases';
import { createGrooveMidiEventProjector, shouldPlayMidiEvent } from '#/modules/MIDI/useCases';
import * as synthVoices from '#/modules/Synth/useCases';

import { type DeviceNodeEntry } from '../../buildDeviceChain';
import { builtinSynthVoice } from '../../scheduling/builtinSynthVoice';
import { scheduleTrackClips } from '../scheduleTrackClips';

// The real built-in voice port, as the composition root registers it: this spec
// observes the connectors `scheduleTrackClips` passes into the real builders.
builtinSynthVoice.configure(synthVoices);

/** Stored device parameter values that enable every layer of the synth mixer. */
const MULTI_LAYER_SYNTH_PARAMETERS: Record<string, number> = {
    waveform: 2,
    attack: 0.01,
    decay: 0.2,
    sustain: 0.7,
    release: 0.3,
    filterCutoff: 2500,
    filterResonance: 0.5,
    filterType: 0,
    filterEnvAmount: 1000,
    detune: 8,
    gain: 0.25,
    osc2Waveform: 2,
    osc2Detune: 6,
    osc2Mix: 0.5,
    subOscLevel: 0.2,
    noiseLevel: 0.04,
    vibratoRate: 0,
    vibratoDepth: 0,
    vibratoDelay: 0.3,
    stereoSpread: 0,
    filterVelocitySensitivity: 0.3,
};

function projectPpqEndpoints({
    startPpq,
    endPpq,
    defaultTempo,
    sampleRate,
}: {
    startPpq: number;
    endPpq: number;
    defaultTempo: number;
    sampleRate: number;
}) {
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
}

function overfullLabels(graph: FanInGraph): string[] {
    return overfullInputs(graph.nodes).map(
        ({ node, inputIndex, sources }) => `${node.kind}#${node.id}[${inputIndex}] <- ${sources.length}`
    );
}

/** Every node that reaches `destination` through the recorded input connections. */
function ancestorsOf(destination: FanInNode): Set<FanInNode> {
    const seen = new Set<FanInNode>();
    const stack = destination.inputs.flat();
    while (stack.length > 0) {
        const node = stack.pop()!;
        if (seen.has(node)) {
            continue;
        }
        seen.add(node);
        stack.push(...node.inputs.flat());
    }
    return seen;
}

async function scheduleTrackFanIn(
    graph: FanInGraph,
    deviceType: string,
    parameterValues: Record<string, number>,
    pitch: number
): Promise<FanInNode> {
    const context = graph.ctx;
    const track = createTrack({ id: 'track-fan-in', kind: 'midi', name: 'Fan-in', withoutDefaultDevice: true });
    track.devices = [{ id: 'device-fan-in', name: 'Voice', type: deviceType, bypassed: false, parameterValues }];
    track.clips = [
        {
            id: 'clip-fan-in',
            trackId: track.id,
            type: 'midi',
            name: 'Fan-in clip',
            startBeat: 0,
            endBeat: 4,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '#fff',
            locked: false,
            muted: false,
        },
    ];
    const midi = {
        probabilitySeed: 1,
        notesByClipId: {
            'clip-fan-in': [{ id: 'note-fan-in', pitch, startBeat: 0, duration: 1, velocity: 100 }],
        },
        ccByClipId: {},
        pitchBendByClipId: {},
    };
    const trackInputNode = context.createGain();
    await scheduleTrackClips({
        offlineCtx: context as unknown as OfflineAudioContext,
        track,
        midi,
        trackInputNode: trackInputNode as unknown as GainNode,
        trackGainNode: context.createGain() as unknown as GainNode,
        trackPanNode: {} as StereoPannerNode,
        destination: {} as AudioNode,
        durationSeconds: 1,
        defaultTempo: 120,
        changes: [],
        includeAutomation: false,
        projections: {
            projectMidiEvents: createGrooveMidiEventProjector(null),
            projectPpqEndpoints,
            resolveTempoAtBeat: ({ defaultTempo }) => defaultTempo,
            selectMidiEventProbability: shouldPlayMidiEvent,
            projectChordPitch: ({ pitch: chordPitch }) => chordPitch,
            processYeastMidi: null,
            evaluateAutomationValue: null,
        },
        allTracks: [track],
        deviceEntriesByTrack: new Map<string, DeviceNodeEntry[]>([[track.id, []]]),
    });
    return trackInputNode as unknown as FanInNode;
}

describe('scheduleTrackClips built-in voice fan-in', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('threads the offline sum connector through the real multi-layer synth voice', async () => {
        const graph = createFanInAudioContext();
        graph.installGlobals();
        const nodesBefore = graph.nodes.length;

        const trackInputNode = await scheduleTrackFanIn(graph, 'builtin-synth', MULTI_LAYER_SYNTH_PARAMETERS, 60);

        expect(graph.nodes.length).toBeGreaterThan(nodesBefore);
        expect(overfullLabels(graph)).toEqual([]);
        // A no-op connector would leave the mixer and its sources disconnected:
        // the track input would have no path back to the voice's oscillator.
        const reachable = ancestorsOf(trackInputNode);
        expect([...reachable].some((node) => node.kind === 'oscillator')).toBe(true);
        expect([...reachable].some((node) => node.kind === 'buffer-source')).toBe(true);
    });

    it('threads the offline sum connector through the real clap drum-kit voice', async () => {
        const graph = createFanInAudioContext();
        graph.installGlobals();
        const nodesBefore = graph.nodes.length;

        const trackInputNode = await scheduleTrackFanIn(graph, 'builtin-drum-kit', { kit: 0 }, 39);

        expect(graph.nodes.length).toBeGreaterThan(nodesBefore);
        expect(overfullLabels(graph)).toEqual([]);
        const reachable = ancestorsOf(trackInputNode);
        // The clap's noise bursts feed its filter only through the connector;
        // the reachability proves the connector did not discard those edges.
        expect([...reachable].some((node) => node.kind === 'buffer-source')).toBe(true);
    });
});
