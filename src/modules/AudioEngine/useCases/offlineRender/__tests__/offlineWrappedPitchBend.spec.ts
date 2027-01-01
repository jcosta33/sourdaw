import { describe, expect, it } from 'vitest';

import { createTrack } from '#/modules/Arrangement/useCases';
import { createGrooveMidiEventProjector, projectChannelBend, shouldPlayMidiEvent } from '#/modules/MIDI/useCases';
import * as synthVoices from '#/modules/Synth/useCases';
import { projectPpqEndpoints, resolveTempoAtBeat } from '#/modules/Transport/useCases';

import { type NoteExpressionControls } from '../../../engine/noteExpression';
import { type NativeDspNode } from '../../../repositories/deviceStrategy/nativeDspDeviceFactories';
import { NativeDspDeviceStrategy } from '../../../repositories/deviceStrategy/NativeDspDeviceStrategy';
import { type DeviceNodeEntry } from '../../buildDeviceChain';
import { builtinSynthVoice } from '../../scheduling/builtinSynthVoice';
import { schedulePendingSuspends } from '../schedulePendingSuspends';
import { scheduleTrackClips } from '../scheduleTrackClips';
import { type PendingWorkletEvent } from '../types';

builtinSynthVoice.configure(synthVoices);

const SAMPLE_RATE = 48_000;
const NOTE_CHANNEL = 3;
const REPEATED_HEAD_FRAMES = [48_000, 96_000];

type MidiSnapshot = NonNullable<Parameters<typeof scheduleTrackClips>[0]['midi']>;
type Note = MidiSnapshot['notesByClipId'][string][number];

type Dispatch = {
    type: 'on' | 'off' | 'expression';
    frame: number | undefined;
    pitch: number;
    channel: number | undefined;
    bendSemitones?: number;
};

async function scheduleExport({
    noteOverrides,
    loopEnabled = true,
    bendBeat = 1,
}: {
    noteOverrides?: Partial<Note>;
    loopEnabled?: boolean;
    bendBeat?: number;
} = {}): Promise<Dispatch[]> {
    const track = createTrack({ id: 'track', kind: 'midi', name: 'Levain', withoutDefaultDevice: true });
    track.devices = [{ id: 'levain', type: 'levain', name: 'Levain', bypassed: false, parameterValues: {} }];
    track.clips = [
        {
            id: 'clip',
            trackId: track.id,
            type: 'midi',
            name: 'MIDI Clip',
            startBeat: 0,
            endBeat: 6,
            loopEnabled,
            loopLength: 2,
            midiOffsetBeats: 2,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '#fff',
            locked: false,
            muted: false,
        },
    ];

    const midi: MidiSnapshot = {
        notesByClipId: {
            clip: [
                {
                    id: 'note',
                    pitch: 60,
                    channel: NOTE_CHANNEL,
                    startBeat: 3.2,
                    duration: 1.6,
                    velocity: 100,
                    pitchBend: 0,
                    pitchBendRangeSemitones: 48,
                    ...noteOverrides,
                },
            ],
        },
        ccByClipId: {},
        pitchBendByClipId: {
            clip: [{ id: 'wheel', channel: NOTE_CHANNEL, channelScoped: true, beat: bendBeat, value: 4096 }],
        },
        probabilitySeed: 0,
    };

    const dispatches: Dispatch[] = [];
    const node: NativeDspNode & NoteExpressionControls = {
        workletNode: {} as AudioWorkletNode,
        ready: Promise.resolve({}),
        noteOn: ({ noteOrPad: pitch, channel, sampleFrame: frame }) => {
            dispatches.push({ type: 'on', frame, pitch, channel });
        },
        noteOff: ({ noteOrPad: pitch, channel, sampleFrame: frame }) => {
            dispatches.push({ type: 'off', frame, pitch, channel });
        },
        noteExpression: ({ note: pitch, channel, bendSemitones, sampleFrame: frame }) => {
            dispatches.push({ type: 'expression', frame, pitch, channel, bendSemitones });
        },
    };
    const strategy = new NativeDspDeviceStrategy(node);
    const entry: DeviceNodeEntry = {
        deviceId: 'levain',
        deviceType: 'levain',
        contributesAudio: true,
        node: strategy.node,
        strategy,
        instrumentControls: {
            noteOn: (request) => strategy.noteOn(request),
            noteOff: (request) => strategy.noteOff(request),
        },
    };
    const offlineCtx = { sampleRate: SAMPLE_RATE } as OfflineAudioContext;
    const pendingWorkletEvents: PendingWorkletEvent[] = [];
    const durationSeconds = 3.5;
    await scheduleTrackClips({
        offlineCtx,
        track,
        midi,
        trackInputNode: {} as GainNode,
        trackGainNode: {} as GainNode,
        trackPanNode: {} as StereoPannerNode,
        destination: {} as AudioNode,
        durationSeconds,
        regionEndSeconds: durationSeconds,
        defaultTempo: 120,
        changes: [],
        includeAutomation: false,
        projections: {
            projectMidiEvents: createGrooveMidiEventProjector(null),
            projectChannelBend,
            projectPpqEndpoints,
            resolveTempoAtBeat,
            selectMidiEventProbability: shouldPlayMidiEvent,
            projectChordPitch: ({ pitch }) => pitch,
            processYeastMidi: null,
            evaluateAutomationValue: null,
        },
        pendingWorkletEvents,
        deviceEntriesByTrack: new Map([[track.id, [entry]]]),
    });
    schedulePendingSuspends(offlineCtx, pendingWorkletEvents, durationSeconds);
    return dispatches;
}

function bendsAt(dispatches: Dispatch[], frames: number[]) {
    return dispatches
        .filter(({ type, frame }) => type === 'expression' && frame !== undefined && frames.includes(frame))
        .map(({ frame, channel, pitch, bendSemitones }) => [frame, channel, pitch, bendSemitones]);
}

describe('offline export of stored channel pitch bend at note starts', () => {
    it('applies the fresh pass-head bend to the same-channel wrapped tails', async () => {
        const dispatches = await scheduleExport();
        expect(
            dispatches
                .filter(
                    ({ type, frame }) => type === 'on' && frame !== undefined && REPEATED_HEAD_FRAMES.includes(frame)
                )
                .map(({ frame, channel, pitch }) => [frame, channel, pitch])
        ).toEqual([
            [48_000, NOTE_CHANNEL, 60],
            [96_000, NOTE_CHANNEL, 60],
        ]);
        // A half-scale move at the channel's two-semitone depth bends by one semitone.
        expect(bendsAt(dispatches, REPEATED_HEAD_FRAMES)).toEqual([
            [48_000, NOTE_CHANNEL, 60, 1],
            [96_000, NOTE_CHANNEL, 60, 1],
        ]);
    });

    it('keeps the initial clip head and each uncut onset on its own flat bend', async () => {
        expect(bendsAt(await scheduleExport(), [0, 28_800, 76_800, 124_800])).toEqual([
            [0, NOTE_CHANNEL, 60, 0],
            [28_800, NOTE_CHANNEL, 60, 0],
            [76_800, NOTE_CHANNEL, 60, 0],
            [124_800, NOTE_CHANNEL, 60, 0],
        ]);
    });

    it('keeps wrapped tails on a different MIDI channel flat', async () => {
        const otherChannel = 4;
        expect(
            bendsAt(await scheduleExport({ noteOverrides: { channel: otherChannel } }), REPEATED_HEAD_FRAMES)
        ).toEqual([
            [48_000, otherChannel, 60, 0],
            [96_000, otherChannel, 60, 0],
        ]);
    });

    it('lets the note own a bend point on the same frame as the pass-head bend', async () => {
        const dispatches = await scheduleExport({
            noteOverrides: { expression: { pitchBend: [{ offsetBeats: 0.8, value: 1024 }] } },
        });
        expect(bendsAt(dispatches, REPEATED_HEAD_FRAMES)).toEqual([
            [48_000, NOTE_CHANNEL, 60, 6],
            [96_000, NOTE_CHANNEL, 60, 6],
        ]);
    });

    it('lets a later note-owned bend point reclaim the bend at its recorded depth', async () => {
        const dispatches = await scheduleExport({
            noteOverrides: { expression: { pitchBend: [{ offsetBeats: 1.3, value: 1024 }] } },
        });
        expect(bendsAt(dispatches, [48_000, 60_000, 96_000, 108_000])).toEqual([
            [48_000, NOTE_CHANNEL, 60, 1],
            [60_000, NOTE_CHANNEL, 60, 6],
            [96_000, NOTE_CHANNEL, 60, 1],
            [108_000, NOTE_CHANNEL, 60, 6],
        ]);
    });

    it.each([
        { bendBeat: 0.5, bendSemitones: 0 },
        { bendBeat: 1.5, bendSemitones: 1 },
    ])('preserves the recorded order of a cropped note and a bend at content beat $bendBeat', async (row) => {
        const dispatches = await scheduleExport({
            loopEnabled: false,
            noteOverrides: { startBeat: 1, duration: 2 },
            bendBeat: row.bendBeat,
        });
        expect(bendsAt(dispatches, [0])).toEqual([[0, NOTE_CHANNEL, 60, row.bendSemitones]]);
    });
});
