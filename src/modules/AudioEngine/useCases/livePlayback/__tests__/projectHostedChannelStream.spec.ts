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
import {
    createGrooveMidiEventProjector,
    projectChannelBend,
    projectClipControllerEvents,
    shouldPlayMidiEvent,
} from '#/modules/MIDI/useCases';
import { projectPpqEndpoints as projectTempoMapEndpoints } from '#/modules/Transport/useCases';

import { type AudioGraphScheduledMidiEvent } from '../../../models/AudioGraphBackend';
import {
    type OfflineClipControllerProjector,
    type OfflineMidiEventProjector,
} from '../../../repositories/offlineScheduler/offlineMidiEventProjectorState';
import { type OfflinePpqEndpointProjector } from '../../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { type ResolvedClip } from '../../offlineRender/resolveTrackClipsWithComping';
import { channelMessagesInSpan } from '../channelMessagesInSpan';
import { liveTempoTimeline } from '../liveTempoTimeline';
import { mergeChannelMessages } from '../mergeChannelMessages';
import { projectHostedChannelStream, type ProjectHostedChannelStreamInput } from '../projectHostedChannelStream';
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
            registeredParameterChase: 'none',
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

    it('sends stored controllers, and no bend, to a built-in instrument that hosts them', () => {
        expect(project(track(builtinInstrument, [clip()]))).toEqual([
            control(2.25, 2, 1, 64),
            control(2.5, 0, 64, 127),
            { time: 2.5, note: 60, velocity: 100, channel: 0, isNoteOn: true },
            { time: 3, note: 60, velocity: 0, channel: 0, isNoteOn: false },
            control(3.5, 0, 64, 0),
        ]);
    });

    it('addresses no channel message to Crumbs, which voices keys alone', () => {
        expect(project(track(crumbsInstrument, [clip()]))).toEqual([
            { time: 2.5, note: 60, velocity: 100, channel: 0, isNoteOn: true },
            { time: 3, note: 60, velocity: 0, channel: 0, isNoteOn: false },
        ]);
    });
});

/** The channel messages a target plays over the span, as the programme admits them. */
function messagesInSpan(
    input: ProjectHostedChannelStreamInput & Readonly<{ span: Readonly<{ startSeconds: number; endSeconds: number }> }>
) {
    return channelMessagesInSpan(projectHostedChannelStream(input), input.span, input.sampleRate);
}

describe('projectHostedChannelStream — messages merged with the notes (#7685)', () => {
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
        return messagesInSpan({
            clips: movesByClip.map((_, index) => resolved(index)),
            source: {
                ccByClipId: {},
                pitchBendByClipId: {},
                projectClipControllers,
                projectChannelBend: null,
                registeredParameterChase: 'none',
            },
            projectBeatToSeconds: identityBeatToSeconds,
            sampleRate: SAMPLE_RATE,
            span: { startSeconds: 0, endSeconds: 10 },
        });
    }

    it('orders controllers and bends by frame, so a Reset All Controllers after a bend is the later write', () => {
        const playing: ResolvedClip = { ...clip(), regionStartBeat: 4, regionEndBeat: 8, sourceStartBeat: 0 };

        const stream = projectHostedChannelStream({
            clips: [playing],
            source: {
                ccByClipId: {
                    'clip-a': [
                        { id: 'reset', controller: 121, value: 0, beat: 2, channel: 0 },
                        { id: 'wheel', controller: 1, value: 9, beat: 0.5, channel: 0 },
                    ],
                },
                pitchBendByClipId: {
                    'clip-a': [
                        { id: 'bend-early', value: 4096, beat: 1, channel: 0 },
                        { id: 'bend-late', value: 2000, beat: 3, channel: 0 },
                    ],
                },
                projectClipControllers: projectClipControllerEvents,
                projectChannelBend,
                registeredParameterChase: 'none',
            },
            projectBeatToSeconds: (beat) => beat * SECONDS_PER_BEAT,
            sampleRate: SAMPLE_RATE,
        });

        expect(
            stream.map(({ message }) => (message.kind === 'control-change' ? message.controller : message.kind))
        ).toEqual([1, 'pitch-bend', 121, 'pitch-bend']);
    });

    it('puts a controller ahead of a bend on one frame and keeps the bend’s own channel', () => {
        const playing: ResolvedClip = { ...clip(), regionStartBeat: 4, regionEndBeat: 8, sourceStartBeat: 0 };

        const stream = projectHostedChannelStream({
            clips: [playing],
            source: {
                ccByClipId: { 'clip-a': [{ id: 'wheel', controller: 1, value: 9, beat: 2, channel: 3 }] },
                pitchBendByClipId: { 'clip-a': [{ id: 'bend', value: 4096, beat: 2, channel: 5 }] },
                projectClipControllers: projectClipControllerEvents,
                projectChannelBend,
                registeredParameterChase: 'none',
            },
            projectBeatToSeconds: (beat) => beat * SECONDS_PER_BEAT,
            sampleRate: SAMPLE_RATE,
        });

        expect(stream.map(({ channel, message }) => `${channel}:${message.kind}`)).toEqual([
            '3:control-change',
            '5:pitch-bend',
        ]);
    });

    it('orders a closing-line lift ahead of another clip’s head press on the same frame even when clips arrive out of start order', () => {
        const projectClipControllers: OfflineClipControllerProjector = ({ clip: playing }) =>
            playing.startBeat === 0 ? [move(0, 1, true)] : [move(127, 1, false)];
        const messages = messagesInSpan({
            clips: [resolved(1), resolved(0)],
            source: {
                ccByClipId: {},
                pitchBendByClipId: {},
                projectClipControllers,
                projectChannelBend: null,
                registeredParameterChase: 'none',
            },
            projectBeatToSeconds: identityBeatToSeconds,
            sampleRate: SAMPLE_RATE,
            span: { startSeconds: 0, endSeconds: 10 },
        });

        expect(messages).toEqual([control(1, 0, PEDAL, 0), control(1, 0, PEDAL, 127)]);
    });

    it('B4: two moves ascending by one ulp inside one frame keep their written times', () => {
        const messages = messagesFor([[move(1, 4), move(2, 4.000000000000001)]]);

        expect(messages.map((event) => event.time)).toEqual([4, 4.000000000000001]);
        expect(mergeChannelMessages([], messages, SAMPLE_RATE)).toEqual(messages);
    });
});

describe('projectHostedChannelStream — a frozen take’s stored rows (#7685)', () => {
    type ControlRow = Readonly<{ id: string; controller: number; value: number; beat: number; channel: number }>;
    type BendRow = Readonly<{ id: string; value: number; beat: number; channel: number }>;

    const beatToSeconds = (beat: number): number => beat * SECONDS_PER_BEAT;

    /** A take recorded over source beats 0..4 whose pass head sounds at beat 4, its rows on source beats. */
    function frozenSource(controlChanges: readonly ControlRow[], pitchBends: readonly BendRow[] = []) {
        return {
            sourceClipId: 'recorded',
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
            rows: {
                notes: { present: true, value: [] },
                controlChanges: { present: true, value: [...controlChanges] },
                pitchBends: { present: true, value: [...pitchBends] },
            },
        };
    }

    function resolvedClip(
        overrides: Partial<Track['clips'][number]> & { midiTakeSource?: ResolvedClip['midiTakeSource'] }
    ): ResolvedClip {
        const base = clip(overrides);
        const resolved: ResolvedClip = {
            ...base,
            regionStartBeat: base.startBeat,
            regionEndBeat: base.endBeat,
            sourceStartBeat: base.startBeat,
        };
        if (overrides.midiTakeSource) {
            resolved.midiTakeSource = overrides.midiTakeSource;
        }
        return resolved;
    }

    function messagesFor(
        clips: readonly ResolvedClip[],
        stored: Pick<MidiStoreState, 'ccByClipId' | 'pitchBendByClipId'> = { ccByClipId: {}, pitchBendByClipId: {} }
    ) {
        return messagesInSpan({
            clips,
            source: {
                ...stored,
                projectClipControllers: projectClipControllerEvents,
                projectChannelBend,
                registeredParameterChase: 'none',
            },
            projectBeatToSeconds: beatToSeconds,
            sampleRate: SAMPLE_RATE,
            span: { startSeconds: 0, endSeconds: 100 },
        });
    }

    const bend = (time: number, value: number) => ({
        time,
        channel: 0,
        message: { kind: 'pitch-bend', value: 8192 + value },
    });

    const performance = frozenSource(
        [
            { id: 'mod', controller: 1, value: 64, beat: 0.5, channel: 0 },
            { id: 'down', controller: 64, value: 127, beat: 1, channel: 0 },
            { id: 'up', controller: 64, value: 0, beat: 3, channel: 0 },
        ],
        [{ id: 'bend', value: 4096, beat: 2, channel: 0 }]
    );

    const rows: readonly Readonly<{
        name: string;
        clips: readonly ResolvedClip[];
        stored?: Pick<MidiStoreState, 'ccByClipId' | 'pitchBendByClipId'>;
        expected: readonly ReturnType<typeof control | typeof bend>[];
    }>[] = [
        {
            name: 'sends its stored CC1, CC64 press and lift and bend on each repeat of a repeated take',
            clips: [
                resolvedClip({
                    id: 'frozen',
                    startBeat: 4,
                    endBeat: 12,
                    loopEnabled: true,
                    loopLength: 4,
                    midiTakeSource: performance,
                }),
            ],
            expected: [
                control(2.25, 0, 1, 64),
                control(2.5, 0, 64, 127),
                bend(3, 4096),
                control(3.5, 0, 64, 0),
                control(4.25, 0, 1, 64),
                control(4.5, 0, 64, 127),
                bend(5, 4096),
                control(5.5, 0, 64, 0),
            ],
        },
        {
            name: 'orders its closing-line lift ahead of the head press of the clip that follows it',
            // The following clip is listed first, so only the closing-line rule puts the lift ahead.
            clips: [
                resolvedClip({ id: 'after', startBeat: 8, endBeat: 12 }),
                resolvedClip({
                    id: 'frozen',
                    startBeat: 4,
                    endBeat: 8,
                    midiTakeSource: frozenSource([
                        { id: 'down', controller: 64, value: 127, beat: 1, channel: 0 },
                        { id: 'up', controller: 64, value: 0, beat: 4, channel: 0 },
                    ]),
                }),
            ],
            stored: {
                ccByClipId: { after: [{ id: 'head', controller: 64, value: 127, beat: 0, channel: 0 }] },
                pitchBendByClipId: {},
            },
            expected: [control(2.5, 0, 64, 127), control(4, 0, 64, 0), control(4, 0, 64, 127)],
        },
        {
            name: 'sends nothing for a frozen take with no rows',
            clips: [resolvedClip({ id: 'frozen', startBeat: 4, endBeat: 8, midiTakeSource: frozenSource([]) })],
            expected: [],
        },
        {
            name: 'sends a clip without a take its own stored rows, unchanged',
            clips: [resolvedClip({ id: 'clip-a', startBeat: 4, endBeat: 8 })],
            stored: { ccByClipId: STORED.ccByClipId, pitchBendByClipId: STORED.pitchBendByClipId },
            expected: [control(2.25, 2, 1, 64), control(2.5, 0, 64, 127), bend(3, 4096), control(3.5, 0, 64, 0)],
        },
    ];

    it.each(rows)('$name', ({ clips, stored, expected }) => {
        expect(messagesFor(clips, stored)).toEqual(expected);
    });
});

/**
 * Real clips through the live projection and the real controller, groove and tempo projectors.
 *
 * A beat becomes a time by rounding to a sample, so two beats one ulp apart share a time unless a
 * sample boundary falls between them. Each pair below straddles one: found by searching, from the
 * sample count a head start rounds to, for the neighbouring floats the rounding splits, then an
 * offset whose `offset + (start - offset)` misses the start onto the other side. Each row asserts
 * that split first, so a change to the clock fails the row instead of leaving it blind.
 */
describe('a clip head and the clip before it, through the live projection (#7685)', () => {
    type TempoChanges = Parameters<typeof projectTempoMapEndpoints>[0]['changes'];
    type Fixture = Readonly<{
        name: string;
        tempo: number;
        changes: TempoChanges;
        offset: number;
        start: number;
    }>;

    const projectMidiEventsReal = createGrooveMidiEventProjector(null);
    const CLIP_BEATS = 3;

    const undershoots: readonly Fixture[] = [
        { name: '120 bpm', tempo: 120, changes: [], offset: 1.1, start: 5.100104166666667 },
        { name: '140 bpm', tempo: 140, changes: [], offset: 1.1, start: 5.833357638888889 },
        { name: '150 bpm', tempo: 150, changes: [], offset: 1.1, start: 6.250026041666666 },
        {
            name: 'a tempo change before the boundary',
            tempo: 120,
            changes: [{ id: 'slower', beat: 2, tempo: 90, curve: 'instant' }],
            offset: 1.3,
            start: 3.750015625,
        },
    ];
    const overshoots: readonly Fixture[] = [
        { name: '140 bpm', tempo: 140, changes: [], offset: 1.4, start: 5.83345486111111 },
        { name: '150 bpm', tempo: 150, changes: [], offset: 1.4, start: 6.250078124999999 },
        {
            name: 'a tempo change before the boundary',
            tempo: 120,
            changes: [{ id: 'slower', beat: 2, tempo: 90, curve: 'instant' }],
            offset: 0.7,
            start: 3.7500781249999995,
        },
    ];

    function secondsOf({ tempo, changes }: Fixture, beat: number): number {
        return projectTempoMapEndpoints({
            startPpq: beat,
            endPpq: beat,
            defaultTempo: tempo,
            sampleRate: SAMPLE_RATE,
            changes,
        }).startSeconds;
    }

    function hostedEvents(
        fixture: Fixture,
        clips: Track['clips'],
        stored: {
            notes?: MidiStoreState['notesByClipId'];
            controllers: MidiStoreState['ccByClipId'];
        },
        span = { startSeconds: 0, endSeconds: 1000 }
    ): readonly AudioGraphScheduledMidiEvent[] {
        const strip = track(hostedInstrument, clips);
        const programme = projectLiveMidiProgramme({
            stripTracks: [strip],
            attachedInstanceIds: new Set(['i1']),
            bakedStripIds: new Set(),
            carriedStripIds: new Set([strip.id]),
            notesByClipId: stored.notes ?? {},
            takeLanes: takeLaneStore.value,
            tempoTimeline: liveTempoTimeline,
            probabilitySeed: 1,
            defaultTempo: fixture.tempo,
            sampleRate: SAMPLE_RATE,
            changes: fixture.changes,
            projectPpqEndpoints: projectTempoMapEndpoints,
            projectMidiEvents: projectMidiEventsReal,
            selectProbability: shouldPlayMidiEvent,
            projectChordPitch: null,
            resolveArticulationId: null,
            hostedChannelMessages: {
                ccByClipId: stored.controllers,
                pitchBendByClipId: {},
                projectClipControllers: projectClipControllerEvents,
                projectChannelBend,
                registeredParameterChase: 'none',
            },
            span,
        });
        return programme.targets.flatMap((target) => target.events);
    }

    const sustain = (id: string, beat: number, value: number) => ({
        id,
        controller: 64,
        value,
        beat,
        channel: 0,
    });

    /** Clip A ends where clip B begins at `start`; B enters its material at `offset`. */
    function abutting(fixture: Fixture) {
        const { start, offset } = fixture;
        const first = clip({ id: 'clip-a', startBeat: start - CLIP_BEATS, endBeat: start });
        const second = clip({ id: 'clip-b', startBeat: start, endBeat: start + CLIP_BEATS, midiOffsetBeats: offset });
        return { clips: [first, second] };
    }

    function label(event: AudioGraphScheduledMidiEvent): string {
        if ('message' in event) {
            return event.message.kind === 'control-change'
                ? `cc${event.message.controller}:${event.message.value}`
                : event.message.kind;
        }
        return event.isNoteOn ? `on${event.note}` : `off${event.note}`;
    }

    it.each(undershoots)(
        'B1/B3: the lift of the clip before and the press of the clip after, $name, share one instant, lift first',
        (fixture) => {
            const { start, offset } = fixture;
            // The row's premise: the rebased head lands a float under the start, on the sample before it.
            expect(offset + (start - offset)).toBeLessThan(start);
            expect(secondsOf(fixture, offset + (start - offset))).toBeLessThan(secondsOf(fixture, start));
            const { clips } = abutting(fixture);

            const events = hostedEvents(fixture, clips, {
                controllers: {
                    'clip-a': [sustain('a-down', 0, 127), sustain('a-up', CLIP_BEATS, 0)],
                    'clip-b': [sustain('b-down', offset, 127)],
                },
            });

            expect(events.map(label)).toEqual(['cc64:127', 'cc64:0', 'cc64:127']);
            expect(events.map((event) => event.time)).toEqual([
                secondsOf(fixture, start - CLIP_BEATS),
                secondsOf(fixture, start),
                secondsOf(fixture, start),
            ]);
        }
    );

    it.each(overshoots)(
        'B2: a head controller and a head strike, $name, share one instant, controller first',
        (fixture) => {
            const { start, offset } = fixture;
            // The row's premise: the rebased head lands a float over the start, on the sample after it.
            expect(offset + (start - offset)).toBeGreaterThan(start);
            expect(secondsOf(fixture, offset + (start - offset))).toBeGreaterThan(secondsOf(fixture, start));
            const head = clip({ id: 'clip-b', startBeat: start, endBeat: start + CLIP_BEATS, midiOffsetBeats: offset });

            const events = hostedEvents(fixture, [head], {
                notes: { 'clip-b': [{ id: 'n', pitch: 60, startBeat: offset, duration: 1, velocity: 100 }] },
                controllers: { 'clip-b': [{ id: 'mod', controller: 1, value: 64, beat: offset, channel: 0 }] },
            });

            expect(events.map(label)).toEqual(['cc1:64', 'on60', 'off60']);
            expect(events[0]?.time).toBe(secondsOf(fixture, start));
            expect(events[1]?.time).toBe(secondsOf(fixture, start));
        }
    );

    describe('with the clip before holding a note that ends on the boundary', () => {
        const fixture = undershoots[0]!;
        const { start, offset } = fixture;
        const { clips } = abutting(fixture);
        const stored = {
            notes: { 'clip-a': [{ id: 'held', pitch: 60, startBeat: 0, duration: CLIP_BEATS, velocity: 100 }] },
            controllers: {
                'clip-a': [sustain('a-down', 0, 127), sustain('a-up', CLIP_BEATS, 0)],
                'clip-b': [sustain('b-down', offset, 127)],
            },
        };

        it('B4: the release of the note stays ahead of the lift and the press', () => {
            expect(hostedEvents(fixture, clips, stored).map(label)).toEqual([
                'cc64:127',
                'on60',
                'off60',
                'cc64:0',
                'cc64:127',
            ]);
        });

        it('B4: a span opening on the boundary keeps the lift and the press it holds', () => {
            const events = hostedEvents(fixture, clips, stored, {
                startSeconds: secondsOf(fixture, start),
                endSeconds: 1000,
            });

            expect(events.filter((event) => 'message' in event).map(label)).toEqual(['cc64:0', 'cc64:127']);
        });
    });

    it('places a controller and a note on one content beat of a later loop pass at one instant, controller first', () => {
        const fixture: Fixture = { name: 'looped', tempo: 120, changes: [], offset: 0.2, start: 0.9 };
        const looped = clip({
            id: 'clip-b',
            startBeat: fixture.start,
            endBeat: fixture.start + 4,
            midiOffsetBeats: fixture.offset,
            loopEnabled: true,
            loopLength: 2,
        });

        const events = hostedEvents(fixture, [looped], {
            notes: { 'clip-b': [{ id: 'n', pitch: 60, startBeat: 1.3, duration: 0.25, velocity: 100 }] },
            controllers: { 'clip-b': [{ id: 'mod', controller: 1, value: 64, beat: 1.3, channel: 0 }] },
        });

        expect(events.map(label)).toEqual(['cc1:64', 'on60', 'off60', 'cc1:64', 'on60', 'off60']);
        expect(events[3]?.time).toBe(events[4]?.time);
        expect(events[0]?.time).toBe(events[1]?.time);
    });

    it('places a controller and a note on one content beat straddling a sample boundary in a loop at one instant, controller first', () => {
        const fixture: Fixture = { name: 'loop sample boundary', tempo: 120, changes: [], offset: 0, start: 0.3 };
        const looped = clip({
            id: 'clip-loop',
            startBeat: fixture.start,
            endBeat: fixture.start + 4,
            midiOffsetBeats: fixture.offset,
            loopEnabled: true,
            loopLength: 2,
        });

        const events = hostedEvents(fixture, [looped], {
            notes: { 'clip-loop': [{ id: 'n', pitch: 60, startBeat: 0.1166875, duration: 0.25, velocity: 100 }] },
            controllers: { 'clip-loop': [{ id: 'mod', controller: 1, value: 64, beat: 0.1166875, channel: 0 }] },
        });

        expect(events.map(label)).toEqual(['cc1:64', 'on60', 'off60', 'cc1:64', 'on60', 'off60']);
        expect(events[0]?.time).toBe(events[1]?.time);
        expect(events[3]?.time).toBe(events[4]?.time);
    });

    it('emits closing lift then head press on the same frame when abutting clips are given out of start order', () => {
        const fixture = undershoots[0]!;
        const { start, offset } = fixture;
        const { clips } = abutting(fixture);
        const [first, second] = clips;

        const events = hostedEvents(fixture, [second!, first!], {
            controllers: {
                'clip-a': [sustain('a-down', 0, 127), sustain('a-up', CLIP_BEATS, 0)],
                'clip-b': [sustain('b-down', offset, 127)],
            },
        });

        expect(events.map(label)).toEqual(['cc64:127', 'cc64:0', 'cc64:127']);
        expect(events.map((event) => event.time)).toEqual([
            secondsOf(fixture, start - CLIP_BEATS),
            secondsOf(fixture, start),
            secondsOf(fixture, start),
        ]);
    });

    it('orders a controller ahead of its note at the same timestamp for a -1e-10 sub-tolerance trim', () => {
        const startBeat = 2 - 1e-10;
        const fixture: Fixture = {
            name: 'sub-tolerance negative trim',
            tempo: 120,
            changes: [],
            offset: startBeat + 2,
            start: startBeat,
        };
        const trimmed = clip({
            id: 'clip-loop',
            startBeat,
            endBeat: startBeat + 4,
            loopOriginBeat: 0,
            midiOffsetBeats: startBeat + 2,
            loopEnabled: true,
            loopLength: 2,
        });

        const events = hostedEvents(fixture, [trimmed], {
            notes: {
                'clip-loop': [
                    { id: 'n-head', pitch: 60, startBeat: startBeat + 2, duration: 0.02, velocity: 100 },
                    { id: 'n-wrap-1', pitch: 60, startBeat: 2.05, duration: 0.25, velocity: 100 },
                    { id: 'n-wrap-2', pitch: 60, startBeat: 2.5, duration: 0.25, velocity: 100 },
                ],
            },
            controllers: {
                'clip-loop': [
                    { id: 'cc-head', controller: 1, value: 64, beat: startBeat + 2, channel: 0 },
                    { id: 'cc-wrap-1', controller: 1, value: 64, beat: 2.05, channel: 0 },
                    { id: 'cc-wrap-2', controller: 1, value: 64, beat: 2.5, channel: 0 },
                ],
            },
        });

        const expectedPasses = [1.9999999999, 2.05, 2.5, 3.9999999999, 4.05, 4.5];
        expect(events.filter((event) => label(event) === 'cc1:64' || label(event) === 'on60').map(label)).toEqual(
            expectedPasses.flatMap(() => ['cc1:64', 'on60'])
        );
        expect(
            events.filter((event) => label(event) === 'cc1:64' || label(event) === 'on60').map((event) => event.time)
        ).toEqual(expectedPasses.flatMap((beat) => [secondsOf(fixture, beat), secondsOf(fixture, beat)]));
    });

    it('orders a controller ahead of its note at the same timestamp for a +1e-10 sub-tolerance trim', () => {
        const startBeat = 2 + 1e-10;
        const fixture: Fixture = {
            name: 'sub-tolerance positive trim',
            tempo: 120,
            changes: [],
            offset: startBeat + 2,
            start: startBeat,
        };
        const trimmed = clip({
            id: 'clip-loop',
            startBeat,
            endBeat: startBeat + 4,
            loopOriginBeat: 0,
            midiOffsetBeats: startBeat + 2,
            loopEnabled: true,
            loopLength: 2,
        });

        const entryEvents = hostedEvents(fixture, [trimmed], {
            notes: {
                'clip-loop': [
                    { id: 'n-entry-1', pitch: 60, startBeat: 2.0000000001, duration: 0.25, velocity: 100 },
                    { id: 'n-entry-2', pitch: 60, startBeat: 2.5, duration: 0.25, velocity: 100 },
                ],
            },
            controllers: {
                'clip-loop': [
                    { id: 'cc-entry-1', controller: 1, value: 64, beat: 2.0000000001, channel: 0 },
                    { id: 'cc-entry-2', controller: 1, value: 64, beat: 2.5, channel: 0 },
                ],
            },
        });
        const expectedEntryPasses = [2.0000000001, 2.5, 4.0000000001, 4.5];
        expect(entryEvents.filter((event) => label(event) === 'cc1:64' || label(event) === 'on60').map(label)).toEqual(
            expectedEntryPasses.flatMap(() => ['cc1:64', 'on60'])
        );
        expect(
            entryEvents
                .filter((event) => label(event) === 'cc1:64' || label(event) === 'on60')
                .map((event) => event.time)
        ).toEqual(expectedEntryPasses.flatMap((beat) => [secondsOf(fixture, beat), secondsOf(fixture, beat)]));

        const wrappedZeroEvents = hostedEvents(fixture, [trimmed], {
            notes: { 'clip-loop': [{ id: 'n-wrap-zero', pitch: 60, startBeat: 2, duration: 0, velocity: 100 }] },
            controllers: { 'clip-loop': [{ id: 'cc-wrap-zero', controller: 1, value: 64, beat: 2, channel: 0 }] },
        });
        expect(wrappedZeroEvents.map((event) => [label(event), event.time])).toEqual([
            ['cc1:64', secondsOf(fixture, 2.0000000001)],
            ['cc1:64', secondsOf(fixture, 4)],
            ['cc1:64', secondsOf(fixture, 4.0000000001)],
            ['on60', secondsOf(fixture, 4)],
            // A zero-duration note lasts at least one frame (#7685), so its release follows its strike.
            ['off60', secondsOf(fixture, 4) + 1 / SAMPLE_RATE],
            ['cc1:64', secondsOf(fixture, 6)],
            ['on60', secondsOf(fixture, 6)],
            ['off60', secondsOf(fixture, 6) + 1 / SAMPLE_RATE],
        ]);
    });

    it('emits interior sub-SAME_BEAT_TOLERANCE controllers alongside notes on both +1e-10 and -1e-10 trims', () => {
        const positiveStart = 2 + 1e-10;
        const positiveFixture: Fixture = {
            name: 'sub-tolerance positive interior',
            tempo: 120,
            changes: [],
            offset: positiveStart + 2,
            start: positiveStart,
        };
        const positiveTrimmed = clip({
            id: 'clip-pos-interior',
            startBeat: positiveStart,
            endBeat: positiveStart + 4,
            loopOriginBeat: 0,
            midiOffsetBeats: positiveStart + 2,
            loopEnabled: true,
            loopLength: 2,
        });
        const positiveEvents = hostedEvents(positiveFixture, [positiveTrimmed], {
            notes: {
                'clip-pos-interior': [
                    { id: 'n-interior', pitch: 60, startBeat: 2 + 5e-11, duration: 1e-11, velocity: 100 },
                ],
            },
            controllers: {
                'clip-pos-interior': [
                    { id: 'cc-head', controller: 1, value: 10, beat: positiveStart, channel: 0 },
                    { id: 'cc-interior', controller: 1, value: 64, beat: 2 + 5e-11, channel: 0 },
                ],
            },
        });
        expect(
            positiveEvents
                .filter((event) => label(event) === 'cc1:64' || label(event) === 'on60')
                .map((event) => [label(event), event.time])
        ).toEqual([
            ['cc1:64', secondsOf(positiveFixture, 4.00000000005)],
            ['on60', secondsOf(positiveFixture, 4.00000000005)],
            ['cc1:64', secondsOf(positiveFixture, 6.00000000005)],
            ['on60', secondsOf(positiveFixture, 6.00000000005)],
        ]);

        const negativeStart = 2 - 1e-10;
        const negativeFixture: Fixture = {
            name: 'sub-tolerance negative interior',
            tempo: 120,
            changes: [],
            offset: 0,
            start: negativeStart,
        };
        const negativeTrimmed = clip({
            id: 'clip-neg-interior',
            startBeat: negativeStart,
            endBeat: negativeStart + 4,
            loopOriginBeat: 0,
            midiOffsetBeats: 0,
            loopEnabled: true,
            loopLength: 2,
        });
        const negativeEvents = hostedEvents(negativeFixture, [negativeTrimmed], {
            notes: {
                'clip-neg-interior': [
                    { id: 'n-interior', pitch: 60, startBeat: 5e-11, duration: 1e-11, velocity: 100 },
                ],
            },
            controllers: {
                'clip-neg-interior': [{ id: 'cc-interior', controller: 1, value: 64, beat: 5e-11, channel: 0 }],
            },
        });
        expect(
            negativeEvents
                .filter((event) => label(event) === 'cc1:64' || label(event) === 'on60')
                .map((event) => [label(event), event.time])
        ).toEqual([
            ['cc1:64', secondsOf(negativeFixture, 1.99999999995)],
            ['on60', secondsOf(negativeFixture, 1.99999999995)],
            ['cc1:64', secondsOf(negativeFixture, 3.99999999995)],
            ['on60', secondsOf(negativeFixture, 3.99999999995)],
        ]);
    });
});
