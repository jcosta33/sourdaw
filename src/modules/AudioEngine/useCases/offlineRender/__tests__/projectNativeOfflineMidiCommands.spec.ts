/**
 * The native export plays a hosted instrument's stored controllers and bend
 * on the frames the notes they sit under play on (#7297).
 *
 * Compensation is the case that matters: the strip's latency moves every one
 * of its notes, and a controller left at its uncompensated time would press a
 * pedal or move a wheel ahead of the very note it was written for.
 */

import { describe, expect, it } from 'vitest';

import { type Device, type Track } from '#/modules/Arrangement/stores';
import { projectChannelBend, projectClipControllerEvents, shouldPlayMidiEvent } from '#/modules/MIDI/useCases';

import { type OfflineMidiEventProjector } from '../../../repositories/offlineScheduler/offlineMidiEventProjectorState';
import { type OfflinePpqEndpointProjector } from '../../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { liveTempoTimeline } from '../../livePlayback/liveTempoTimeline';
import { type NativeOfflineHostedRuntime } from '../nativeOfflineHostedDevice';
import { projectNativeOfflineMidiCommands } from '../projectNativeOfflineMidiCommands';

const SAMPLE_RATE = 48_000;
/** 1024 frames: an exact binary fraction, so shifted times compare exactly. */
const COMPENSATION_SECONDS = 1024 / SAMPLE_RATE;

const projectPpqEndpoints: OfflinePpqEndpointProjector = ({ startPpq, endPpq, sampleRate }) => {
    const startSamples = Math.round(startPpq * 0.5 * sampleRate);
    const endSamples = Math.round(endPpq * 0.5 * sampleRate);
    return {
        startSamples,
        endSamples,
        durationSamples: endSamples - startSamples,
        startSeconds: startSamples / sampleRate,
        endSeconds: endSamples / sampleRate,
        durationSeconds: (endSamples - startSamples) / sampleRate,
    };
};

const projectMidiEvents: OfflineMidiEventProjector = (input) => {
    if (input.phase === 'sequencer-groove') {
        return input.events;
    }
    const shift = input.iterationStartBeat - input.clipStartBeat;
    return input.events.map((event) => ({ ...event, startBeat: event.startBeat + input.clipStartBeat + shift }));
};

const synth: Device = {
    id: 'synth-1',
    name: 'Synth',
    type: 'external-plugin',
    bypassed: false,
    parameterValues: {},
    externalPluginId: 'synth',
    externalInstanceId: 'instance-synth',
};

const hostedRuntime: NativeOfflineHostedRuntime = {
    loadedInstanceIds: new Set(['instance-synth']),
    onDesktopRuntime: true,
    pluginKind: () => 'instrument',
};

const keys: Track = {
    id: 'midi-1',
    name: 'Keys',
    kind: 'midi',
    muted: false,
    soloed: false,
    armed: false,
    gain: 0.8,
    pan: 0,
    color: '#ff0000',
    clips: [
        {
            id: 'clip-a',
            trackId: 'midi-1',
            name: 'clip-a',
            startBeat: 0,
            endBeat: 4,
            type: 'midi',
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '#00ff00',
            locked: false,
            muted: false,
        },
    ],
    devices: [synth],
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

describe('projectNativeOfflineMidiCommands — a hosted instrument’s stored controllers (#7297)', () => {
    it('moves every controller and bend by the strip’s compensation, as it moves the notes', () => {
        const [command] = projectNativeOfflineMidiCommands({
            track: keys,
            hostedRuntime,
            regionEndSeconds: 4,
            compensationDelaySeconds: COMPENSATION_SECONDS,
            source: {
                notesByClipId: { 'clip-a': [{ id: 'n1', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }] },
                takeLanes: null,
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
                    ccByClipId: {
                        'clip-a': [
                            { id: 'down', controller: 64, value: 127, beat: 1, channel: 0 },
                            { id: 'up', controller: 64, value: 0, beat: 3, channel: 0 },
                        ],
                    },
                    pitchBendByClipId: { 'clip-a': [{ id: 'bend', value: -8192, beat: 2, channel: 0 }] },
                    projectClipControllers: projectClipControllerEvents,
                    projectChannelBend,
                    registeredParameterChase: 'none',
                },
            },
        });

        const shifted = (seconds: number) => seconds + COMPENSATION_SECONDS;
        expect(command?.notes).toEqual([
            { time: shifted(0.5), channel: 0, message: { kind: 'control-change', controller: 64, value: 127 } },
            { time: shifted(0.5), note: 60, velocity: 100, channel: 0, isNoteOn: true },
            { time: shifted(1), note: 60, velocity: 0, channel: 0, isNoteOn: false },
            // The bottom of the wheel: the signed -8192 on the unsigned wire is 0.
            { time: shifted(1), channel: 0, message: { kind: 'pitch-bend', value: 0 } },
            // Past the note-off: the sustain the instrument holds the note under ends here.
            { time: shifted(1.5), channel: 0, message: { kind: 'control-change', controller: 64, value: 0 } },
        ]);
    });

    it('plays the sustain a frozen take stores in its source, not in the clip maps (#7685)', () => {
        const frozenTake = {
            id: 'take-1',
            clipId: 'clip-a',
            name: 'Take 1',
            startBeat: 0,
            endBeat: 4,
            selected: true,
            sourceOffsetBeats: 0,
            midiSource: {
                sourceClipId: 'clip-a',
                sourceEntryBeat: 0,
                sourceEndBeat: 4,
                phaseHeadBeat: 0,
                passLengthBeats: 4,
                rows: {
                    notes: { present: true, value: [] },
                    controlChanges: {
                        present: true,
                        value: [
                            { id: 'down', controller: 64, value: 127, beat: 1, channel: 0 },
                            { id: 'up', controller: 64, value: 0, beat: 3, channel: 0 },
                        ],
                    },
                    pitchBends: { present: true, value: [] },
                },
            },
        };

        const [command] = projectNativeOfflineMidiCommands({
            track: keys,
            hostedRuntime,
            regionEndSeconds: 4,
            compensationDelaySeconds: 0,
            source: {
                notesByClipId: {},
                takeLanes: {
                    lanes: [
                        {
                            id: 'lane-1',
                            trackId: 'midi-1',
                            takes: [frozenTake],
                            activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: 'take-1' }],
                        },
                    ],
                },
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
                    // The clip maps hold nothing: the rows live only in the take's source.
                    ccByClipId: {},
                    pitchBendByClipId: {},
                    projectClipControllers: projectClipControllerEvents,
                    projectChannelBend,
                    registeredParameterChase: 'none',
                },
            },
        });

        expect(command?.notes).toEqual([
            { time: 0.5, channel: 0, message: { kind: 'control-change', controller: 64, value: 127 } },
            { time: 1.5, channel: 0, message: { kind: 'control-change', controller: 64, value: 0 } },
        ]);
    });
});

describe('projectNativeOfflineMidiCommands — the region end', () => {
    // 120 BPM: a beat is 0.5 s. The notes sound 0.5-1 s and 1.5-2 s; the pedal goes down at 1.5 s
    // and the arrangement lifts it at 1.875 s, a beat before the clip ends.
    const pedalDown = { id: 'down', controller: 64, value: 127, beat: 3, channel: 0 };
    const pedalUp = { id: 'up', controller: 64, value: 0, beat: 3.75, channel: 0 };
    const source = {
        notesByClipId: {
            'clip-a': [
                { id: 'n1', pitch: 60, startBeat: 1, duration: 1, velocity: 100 },
                { id: 'n2', pitch: 64, startBeat: 3, duration: 1, velocity: 100 },
            ],
        },
        takeLanes: null,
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
            ccByClipId: { 'clip-a': [pedalDown, pedalUp] },
            pitchBendByClipId: {},
            projectClipControllers: projectClipControllerEvents,
            projectChannelBend,
            registeredParameterChase: 'none',
        },
    } satisfies Parameters<typeof projectNativeOfflineMidiCommands>[0]['source'];

    function project(regionEndSeconds: number, compensationDelaySeconds = 0, pedalRows = [pedalDown, pedalUp]) {
        const [command] = projectNativeOfflineMidiCommands({
            track: keys,
            hostedRuntime,
            regionEndSeconds,
            compensationDelaySeconds,
            source: {
                ...source,
                hostedChannelMessages: {
                    ...source.hostedChannelMessages,
                    ccByClipId: { 'clip-a': pedalRows },
                },
            },
        });
        return command?.notes;
    }

    function pedalLifts(events: ReturnType<typeof project>) {
        return (events ?? []).filter(
            (event) => 'message' in event && event.message.kind === 'control-change' && event.message.value === 0
        );
    }

    it('sends no note or controller that starts after the region end', () => {
        expect(project(1.25)).toEqual([
            { time: 0.5, note: 60, velocity: 100, channel: 0, isNoteOn: true },
            { time: 1, note: 60, velocity: 0, channel: 0, isNoteOn: false },
        ]);
    });

    it('releases a note held across the region end at the region end', () => {
        expect(project(0.75)).toEqual([
            { time: 0.5, note: 60, velocity: 100, channel: 0, isNoteOn: true },
            { time: 0.75, note: 60, velocity: 0, channel: 0, isNoteOn: false },
        ]);
    });

    it('moves the clamped release with the strip’s compensation, like every other event', () => {
        expect(project(0.75, COMPENSATION_SECONDS)).toEqual([
            { time: 0.5 + COMPENSATION_SECONDS, note: 60, velocity: 100, channel: 0, isNoteOn: true },
            { time: 0.75 + COMPENSATION_SECONDS, note: 60, velocity: 0, channel: 0, isNoteOn: false },
        ]);
    });

    it('lifts a pedal still down at the region end, at the region end', () => {
        // The pedal goes down at 1.5 s and the region ends at 1.75 s, so its stored lift at 1.875 s never plays.
        expect(pedalLifts(project(1.75))).toEqual([
            { time: 1.75, channel: 0, message: { kind: 'control-change', controller: 64, value: 0 } },
        ]);
    });

    it('leaves a pedal down at the region end when the arrangement never lifts it later', () => {
        // A whole-song range ends with the content: no move follows, so the pedal stays down as on main.
        expect(pedalLifts(project(1.75, 0, [pedalDown]))).toEqual([]);
    });

    it('counts a closing-line lift on the clip end as the later move that lifts the pedal', () => {
        const closingLift = { id: 'close', controller: 64, value: 0, beat: 4, channel: 0 };

        expect(pedalLifts(project(1.75, 0, [pedalDown, closingLift]))).toEqual([
            { time: 1.75, channel: 0, message: { kind: 'control-change', controller: 64, value: 0 } },
        ]);
    });

    it('reads a half-pressed sustain as down, since only zero lifts it', () => {
        const halfDown = { ...pedalDown, value: 40 };

        expect(pedalLifts(project(1.75, 0, [halfDown, pedalUp]))).toEqual([
            { time: 1.75, channel: 0, message: { kind: 'control-change', controller: 64, value: 0 } },
        ]);
    });

    it('leaves a pedal down when the only later move is another press', () => {
        const laterPress = { ...pedalDown, id: 'press-again', beat: 3.75 };

        expect(pedalLifts(project(1.75, 0, [pedalDown, laterPress]))).toEqual([]);
    });

    it('lifts a pedal whose later press is followed by a later release', () => {
        const laterPress = { ...pedalDown, id: 'press-again', beat: 3.5 };
        const laterRelease = { ...pedalUp, beat: 3.75 };

        expect(pedalLifts(project(1.75, 0, [pedalDown, laterPress, laterRelease]))).toEqual([
            { time: 1.75, channel: 0, message: { kind: 'control-change', controller: 64, value: 0 } },
        ]);
    });

    it.each([0, COMPENSATION_SECONDS])(
        'plays one lift at the region end of a whole-song range whose clip lifts the pedal on its end (compensation %s)',
        (compensation) => {
            // The region ends exactly on the clip end (2 s). The closing-line lift on that frame is the
            // only lift, where main played it at that same time: the region end stands in for it.
            const closingLift = { id: 'close', controller: 64, value: 0, beat: 4, channel: 0 };
            const events = project(2, compensation, [pedalDown, closingLift]) ?? [];

            expect(pedalLifts(events)).toEqual([
                { time: 2 + compensation, channel: 0, message: { kind: 'control-change', controller: 64, value: 0 } },
            ]);
            // The pedal moves are what main sent for this input: the press, then the lift on the clip end.
            expect(events.filter((event) => 'message' in event && event.message.kind === 'control-change')).toEqual([
                {
                    time: 1.5 + compensation,
                    channel: 0,
                    message: { kind: 'control-change', controller: 64, value: 127 },
                },
                { time: 2 + compensation, channel: 0, message: { kind: 'control-change', controller: 64, value: 0 } },
            ]);
        }
    );

    it('moves that lift with the strip’s compensation, like every other event', () => {
        const lifts = pedalLifts(project(1.75, COMPENSATION_SECONDS));

        expect(lifts).toEqual([
            {
                time: 1.75 + COMPENSATION_SECONDS,
                channel: 0,
                message: { kind: 'control-change', controller: 64, value: 0 },
            },
        ]);
    });

    it('adds no lift when the pedal has not gone down by the region end', () => {
        const messages = (project(1.25) ?? []).filter((event) => 'message' in event);

        expect(messages).toEqual([]);
    });

    it('projects routed source tracks onto the destination hosted instrument strip', () => {
        const sourceTrack: Track = {
            ...keys,
            id: 'midi-src',
            name: 'Source',
            devices: [],
            midiOutputTrackId: 'midi-1',
            clips: [{ ...keys.clips[0]!, id: 'clip-src', trackId: 'midi-src' }],
        };
        const destTrack: Track = { ...keys, clips: [] };

        const [command] = projectNativeOfflineMidiCommands({
            track: destTrack,
            stripTracks: [sourceTrack, destTrack],
            hostedRuntime,
            durationSeconds: 4,
            compensationDelaySeconds: COMPENSATION_SECONDS,
            source: {
                notesByClipId: { 'clip-src': [{ id: 'n1', pitch: 64, startBeat: 1, duration: 1, velocity: 90 }] },
                takeLanes: null,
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
                    ccByClipId: {},
                    pitchBendByClipId: {},
                    projectClipControllers: projectClipControllerEvents,
                    projectChannelBend,
                    registeredParameterChase: 'none',
                },
            },
        });

        expect(command?.target).toEqual({ trackId: 'midi-1', deviceId: 'synth-1' });
        expect(command?.notes).toEqual([
            { time: 0.5 + COMPENSATION_SECONDS, note: 64, velocity: 90, channel: 0, isNoteOn: true },
            { time: 1 + COMPENSATION_SECONDS, note: 64, velocity: 0, channel: 0, isNoteOn: false },
        ]);
    });

    it('leaves a muted routed source out by default and includes it in an isolated render', () => {
        const sourceTrack: Track = {
            ...keys,
            id: 'midi-src',
            name: 'Source',
            muted: true,
            devices: [],
            midiOutputTrackId: 'midi-1',
            clips: [{ ...keys.clips[0]!, id: 'clip-src', trackId: 'midi-src' }],
        };
        const destTrack: Track = { ...keys, clips: [] };
        const project = (honorMuted?: boolean) =>
            projectNativeOfflineMidiCommands({
                track: destTrack,
                stripTracks: [sourceTrack, destTrack],
                hostedRuntime,
                honorMuted,
                durationSeconds: 4,
                compensationDelaySeconds: COMPENSATION_SECONDS,
                source: {
                    notesByClipId: { 'clip-src': [{ id: 'n1', pitch: 64, startBeat: 1, duration: 1, velocity: 90 }] },
                    takeLanes: null,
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
                        ccByClipId: {},
                        pitchBendByClipId: {},
                        projectClipControllers: projectClipControllerEvents,
                        projectChannelBend,
                        registeredParameterChase: 'none',
                    },
                },
            });

        expect(project()).toEqual([]);
        expect(project(false)[0]?.notes).toEqual([
            { time: 0.5 + COMPENSATION_SECONDS, note: 64, velocity: 90, channel: 0, isNoteOn: true },
            { time: 1 + COMPENSATION_SECONDS, note: 64, velocity: 0, channel: 0, isNoteOn: false },
        ]);
    });
});
