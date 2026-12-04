/**
 * A hosted instrument plays the track's stored controllers and pitch bend
 * beside its notes (#7297).
 *
 * The failure is silence of a different kind: a mod-wheel ride, a sustain
 * pedal or a bend the clip holds that never becomes a `schedule-midi` entry
 * leaves the plugin playing the notes flat and dry, and nothing reports it.
 * So each case asserts the channel messages a target receives, their frames,
 * and their order against the notes on a shared frame.
 *
 * The controller and bend projectors are the MIDI module's real ones, the
 * pair the composition root hands the live scheduler and the bounce, so a
 * placement here is the placement those carriers make.
 */

import { describe, expect, it } from 'vitest';

import { takeLaneStore, type Device, type Track } from '#/modules/Arrangement/stores';
import { type MidiStoreState } from '#/modules/MIDI/stores';
import { projectChannelBend, projectClipControllerEvents, shouldPlayMidiEvent } from '#/modules/MIDI/useCases';

import { type AudioGraphScheduledMidiEvent } from '../../../models/AudioGraphBackend';
import {
    type OfflineClipControllerProjector,
    type OfflineMidiEventProjector,
} from '../../../repositories/offlineScheduler/offlineMidiEventProjectorState';
import { type OfflinePpqEndpointProjector } from '../../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { type ResolvedClip } from '../../offlineRender/resolveTrackClipsWithComping';
import { liveTempoTimeline } from '../liveTempoTimeline';
import { mergeChannelMessages } from '../mergeChannelMessages';
import { projectHostedChannelMessages } from '../projectHostedChannelMessages';
import { projectLiveMidiProgramme } from '../projectLiveMidiProgramme';

const SAMPLE_RATE = 48_000;
const SECONDS_PER_BEAT = 0.5;

const projectPpqEndpoints: OfflinePpqEndpointProjector = ({ startPpq, endPpq, sampleRate }) => {
    const startSamples = Math.round(startPpq * SECONDS_PER_BEAT * sampleRate);
    const endSamples = Math.round(endPpq * SECONDS_PER_BEAT * sampleRate);
    return {
        startSamples,
        endSamples,
        durationSamples: endSamples - startSamples,
        startSeconds: startSamples / sampleRate,
        endSeconds: endSamples / sampleRate,
        durationSeconds: (endSamples - startSamples) / sampleRate,
    };
};

/** The identity groove: a note plays where its clip pass puts it. */
const projectMidiEvents: OfflineMidiEventProjector = (input) => {
    if (input.phase === 'sequencer-groove') {
        return input.events;
    }
    const shift = input.iterationStartBeat - input.clipStartBeat;
    return input.events.map((event) => ({ ...event, startBeat: event.startBeat + input.clipStartBeat + shift }));
};

function device(overrides: Partial<Device> & { id: string; type: string }): Device {
    return { name: overrides.id, bypassed: false, parameterValues: {}, ...overrides };
}

const hostedInstrument = device({ id: 'd1', type: 'external-plugin', externalInstanceId: 'i1' });
const builtinInstrument = device({ id: 'd1', type: 'levain' });
/** Attached under its own id, and voiced natively by no built-in body. */
const crumbsInstrument = device({ id: 'd1', type: 'builtin-crumbs' });

function track(instrument: Device, clips: Track['clips']): Track {
    return {
        id: 'midi-1',
        name: 'Keys',
        kind: 'midi',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#ff0000',
        clips,
        devices: [instrument],
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'hw_out',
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
    };
}

/** One clip at beats 4..8 (2 s .. 4 s), its rows on clip-relative beats. */
function clip(overrides: Partial<Track['clips'][number]> = {}): Track['clips'][number] {
    return {
        id: 'clip-a',
        trackId: 'midi-1',
        name: 'clip-a',
        startBeat: 4,
        endBeat: 8,
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#00ff00',
        locked: false,
        muted: false,
        ...overrides,
    };
}

const STORED: Pick<MidiStoreState, 'notesByClipId' | 'ccByClipId' | 'pitchBendByClipId'> = {
    notesByClipId: { 'clip-a': [{ id: 'n1', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }] },
    ccByClipId: {
        'clip-a': [
            { id: 'mod', controller: 1, value: 64, beat: 0.5, channel: 2 },
            { id: 'down', controller: 64, value: 127, beat: 1, channel: 0 },
            { id: 'up', controller: 64, value: 0, beat: 3, channel: 0 },
        ],
    },
    pitchBendByClipId: { 'clip-a': [{ id: 'bend', value: 4096, beat: 2, channel: 0 }] },
};

function project(strip: Track, span = { startSeconds: 0, endSeconds: 8 }): readonly AudioGraphScheduledMidiEvent[] {
    const programme = projectLiveMidiProgramme({
        stripTracks: [strip],
        attachedInstanceIds: new Set(['i1', crumbsInstrument.id]),
        bakedStripIds: new Set(),
        carriedStripIds: new Set([strip.id]),
        notesByClipId: STORED.notesByClipId,
        takeLanes: takeLaneStore.value,
        tempoTimeline: liveTempoTimeline,
        probabilitySeed: 1,
        defaultTempo: 120,
        sampleRate: SAMPLE_RATE,
        changes: [],
        projectPpqEndpoints,
        projectMidiEvents,
        selectProbability: shouldPlayMidiEvent,
        projectChordPitch: null,
        resolveArticulationId: null,
        hostedChannelMessages: {
            ccByClipId: STORED.ccByClipId,
            pitchBendByClipId: STORED.pitchBendByClipId,
            projectClipControllers: projectClipControllerEvents,
            projectChannelBend,
        },
        span,
    });
    return programme.targets.flatMap((target) => target.events);
}

const control = (time: number, channel: number, controller: number, value: number) => ({
    time,
    channel,
    message: { kind: 'control-change', controller, value },
});

describe('projectLiveMidiProgramme — a hosted instrument’s stored controllers (#7297)', () => {
    it('sends each controller and bend on its frame, a pedal ahead of the strike it shares a frame with', () => {
        expect(project(track(hostedInstrument, [clip()]))).toEqual([
            control(2.25, 2, 1, 64),
            control(2.5, 0, 64, 127),
            { time: 2.5, note: 60, velocity: 100, channel: 0, isNoteOn: true },
            // A release settles before anything else on its frame.
            { time: 3, note: 60, velocity: 0, channel: 0, isNoteOn: false },
            // The stored signed delta on the unsigned wheel the wire carries: centre 8192.
            { time: 3, channel: 0, message: { kind: 'pitch-bend', value: 8192 + 4096 } },
            control(3.5, 0, 64, 0),
        ]);
    });

    it('sends every pass of a looped clip its own controllers', () => {
        const looped = clip({ endBeat: 12, loopEnabled: true, loopLength: 4 });
        const sustain = project(track(hostedInstrument, [looped])).filter(
            (event) => 'message' in event && event.message.kind === 'control-change' && event.message.controller === 64
        );
        expect(sustain.map((event) => event.time)).toEqual([2.5, 3.5, 4.5, 5.5]);
    });

    it('sends nothing a muted clip holds', () => {
        expect(project(track(hostedInstrument, [clip({ muted: true })]))).toEqual([]);
    });

    it('keeps only the messages that fall inside the span', () => {
        expect(project(track(hostedInstrument, [clip()]), { startSeconds: 3.25, endSeconds: 8 })).toEqual([
            control(3.5, 0, 64, 0),
        ]);
    });

    it('addresses no channel message to a built-in instrument, whose engine body voices keys alone', () => {
        expect(project(track(builtinInstrument, [clip()]))).toEqual([
            { time: 2.5, note: 60, velocity: 100, channel: 0, isNoteOn: true },
            { time: 3, note: 60, velocity: 0, channel: 0, isNoteOn: false },
        ]);
    });

    it('addresses no channel message to Crumbs, which voices keys alone', () => {
        expect(project(track(crumbsInstrument, [clip()]))).toEqual([
            { time: 2.5, note: 60, velocity: 100, channel: 0, isNoteOn: true },
            { time: 3, note: 60, velocity: 0, channel: 0, isNoteOn: false },
        ]);
    });
});

describe('projectHostedChannelMessages — controller times never decrease (#7685)', () => {
    const PEDAL = 64;
    const identityBeatToSeconds = (beat: number): number => beat;

    function move(value: number, beat: number, closesClip = false) {
        return { id: `move-${value}`, controller: PEDAL, value, beat, channel: 0, closesClip };
    }

    /** The clip at `index` starts on beat `index`, which is how the stub projector finds its moves. */
    function resolved(index: number): ResolvedClip {
        return {
            ...clip({ id: `clip-${index}`, startBeat: index, endBeat: 100 }),
            regionStartBeat: index,
            regionEndBeat: 100,
            sourceStartBeat: 0,
        };
    }

    function messagesFor(movesByClip: readonly (readonly ReturnType<typeof move>[])[]) {
        const projectClipControllers: OfflineClipControllerProjector = ({ clip: playing }) =>
            movesByClip[playing.startBeat] ?? [];
        return projectHostedChannelMessages({
            clips: movesByClip.map((_, index) => resolved(index)),
            source: {
                ccByClipId: {},
                pitchBendByClipId: {},
                projectClipControllers,
                projectChannelBend: null,
            },
            projectBeatToSeconds: identityBeatToSeconds,
            sampleRate: SAMPLE_RATE,
            span: { startSeconds: 0, endSeconds: 10 },
        });
    }

    const rows = [
        {
            name: 'a closing lift one ulp after the next clip press, on one frame, is emitted lift first at the press time',
            moves: [[move(0, 4.000000000000001, true)], [move(127, 4)]],
            values: [0, 127],
            times: [4, 4],
        },
        {
            name: 'three moves descending by one ulp inside one frame come out non-decreasing, in posted order',
            moves: [[move(1, 4.000000000000002), move(2, 4.000000000000001), move(3, 4)]],
            values: [1, 2, 3],
            times: [4, 4, 4],
        },
        {
            name: 'a neighbour on another frame keeps its time',
            moves: [[move(1, 4.000000000000001), move(2, 4), move(3, 5)]],
            values: [1, 2, 3],
            times: [4, 4, 5],
        },
    ];

    it.each(rows)('$name', ({ moves, values, times }) => {
        const messages = messagesFor(moves);

        expect(messages.map((event) => 'message' in event && 'value' in event.message && event.message.value)).toEqual(
            values
        );
        expect(messages.map((event) => event.time)).toEqual(times);
        expect(mergeChannelMessages([], messages)).toEqual(messages);
    });
});
