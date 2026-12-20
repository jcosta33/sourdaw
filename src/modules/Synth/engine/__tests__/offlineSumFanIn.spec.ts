import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFanInAudioContext, type FanInGraph, overfullInputs } from '#/helpers/__tests__/audioGraphFanIn.mock';
import { offlineDeterministicSum } from '#/utils/offlineDeterministicSum';

import { type BuiltinSynthParams } from '../../models/BuiltinSynthTypes';
import { type DrumKit, scheduleKitNote } from '../../useCases/drumKitSynth';
import { scheduleDrumKitNote } from '../../useCases/drumSynthEngine/kitDefinitions/scheduleDrumKitNote';
import { scheduleNote } from '../../useCases/scheduleNote';
import { scheduleNoteOffline } from '../../useCases/scheduleNoteOffline';
import { scheduleDrumVoice } from '../drumSynthVoices';

const allLayers = {
    waveform: 'sawtooth',
    attack: 0.3,
    decay: 0.3,
    sustain: 0.8,
    release: 1,
    filterCutoff: 2500,
    filterResonance: 0.5,
    filterType: 'lowpass',
    filterEnvAmount: 1000,
    detune: 8,
    gain: 0.25,
    osc2Waveform: 'sawtooth',
    osc2Detune: 6,
    osc2Mix: 0.5,
    subOscLevel: 0.2,
    noiseLevel: 0.04,
    vibratoRate: 5,
    vibratoDepth: 15,
    vibratoDelay: 0.3,
    stereoSpread: 0.6,
    filterVelocitySensitivity: 0.3,
} satisfies BuiltinSynthParams;

const drumVoiceTypes = [
    'kick',
    'snare',
    'clap',
    'closed-hh',
    'open-hh',
    'tom-low',
    'tom-mid',
    'tom-high',
    'cowbell',
    'rimshot',
    'conga-low',
    'conga-mid',
    'conga-high',
    'maracas',
    'clave',
] as const;

describe('offline built-in voice fan-in', () => {
    let graph: FanInGraph;
    let context: BaseAudioContext;
    let connectSum: (source: AudioNode, destination: AudioNode) => void;

    beforeEach(() => {
        graph = createFanInAudioContext();
        graph.installGlobals();
        context = graph.ctx;
        const sum = offlineDeterministicSum(context);
        connectSum = (source, destination) => sum.connect(source, destination);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    function overfull(): string[] {
        return overfullInputs(graph.nodes).map(
            ({ node, inputIndex, sources }) => `${node.kind}#${node.id}[${inputIndex}] <- ${sources.length}`
        );
    }

    function overfullShape(): string[] {
        return overfullInputs(graph.nodes).map(
            ({ node, inputIndex, sources }) => `${node.kind}[${inputIndex}] <- ${sources.length}`
        );
    }

    it('keeps the offline multi-layer synth mixer at most two incoming connections per input', () => {
        const nodesBefore = graph.nodes.length;

        scheduleNoteOffline(context, context.destination, 60, 0, 1, 100, allLayers, undefined, 1, connectSum);

        expect(graph.nodes.length).toBeGreaterThan(nodesBefore);
        expect(overfull()).toEqual([]);
    });

    it.each(drumVoiceTypes)(
        'keeps the offline %s drum voice at most two incoming connections per input',
        (voiceType) => {
            scheduleDrumVoice(context, context.destination, voiceType, 0, 100, 1, connectSum);

            expect(overfull()).toEqual([]);
        }
    );

    it('threads the offline sum adapter through the synthesized drum-kit scheduler into the clap filter', () => {
        const kit = {
            id: 'test-kit',
            name: 'Test kit',
            voices: [{ name: 'Clap', midiNote: 39, type: 'clap' as const }],
        };

        scheduleDrumKitNote(context, context.destination, kit, 39, 0, 100, 1, 1, connectSum);

        expect(overfull()).toEqual([]);
    });

    it('threads the offline sum adapter through the factory kit scheduler into the synth mixer', () => {
        const kit: DrumKit = {
            id: 'test-factory-kit',
            name: 'Test factory kit',
            voices: [{ name: 'Layered', pitchRange: [60, 60], params: allLayers }],
        };

        scheduleKitNote(context, context.destination, kit, 60, 0, 1, 100, 1, 1, connectSum);

        expect(overfull()).toEqual([]);
    });

    // Live playback passes no offline adapter. The raw direct fan-ins are the
    // live topology this repair must leave untouched.
    it('keeps the live synth mixer fan-in direct when no adapter is passed', () => {
        scheduleNote(context, context.destination, 60, 0, 1, 100, allLayers, undefined, 1);

        expect(overfullShape()).toEqual(['gain[0] <- 4']);
    });

    it('keeps the live clap filter fan-in direct when no adapter is passed', () => {
        scheduleDrumVoice(context, context.destination, 'clap', 0, 100, 1);

        expect(overfullShape()).toEqual(['biquad[0] <- 4']);
    });

    it('keeps the live hi-hat gain fan-in direct when no adapter is passed', () => {
        scheduleDrumVoice(context, context.destination, 'closed-hh', 0, 100, 1);

        expect(overfullShape()).toEqual(['gain[0] <- 6']);
    });
});
