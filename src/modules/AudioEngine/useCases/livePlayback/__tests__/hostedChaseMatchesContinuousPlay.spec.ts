/**
 * A hosted instrument entered at a frame holds the state continuous play leaves
 * it in there (#7685).
 *
 * Two ways to reach engine frame F, compared as the instrument's whole state:
 * - continuous: the transport plays from frame 0 through F, through a loop wrap
 *   first when the case loops, so F is reached on a pass after the seam;
 * - entered: the transport starts playback at F, or locates to F from an
 *   earlier position while playing, and the instrument is handed the entry
 *   chase for F and then the stored messages the engine delivers on F.
 *
 * Both run the production writer (`armNativeLiveMidiWriter`,
 * `pumpNativeLiveMidiWriter`, `entryChaseCommands`) over the real projection,
 * against a store that keeps what it is scheduled by the engine's own frame,
 * `Math.round(time * sampleRate)`, and renders the frames a block covers. The
 * strip's compensation delay is set as the session holds it, in seconds,
 * including delays whose frame count is on or near a half frame: a delay added
 * in seconds and rounded with each stamp lands a stamp a frame away from the
 * chase that folds at the delay's own rounded frames, so a Data Increment
 * applies twice or a press is lost.
 *
 * The stored stream is loop-consistent (the state it leaves at the loop end is
 * the state it holds just before the loop start), because continuous play and
 * an entry agree only there: the stretch the delay carries past the loop end
 * replays at the next pass's start, before the loop start's own chase lands.
 * Stored channel pressure has no row type (only live pressure is forwarded), so
 * the pressure part of the state stays empty on both sides.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type Track } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { projectChannelBend, projectChasedRegisteredParameters } from '#/modules/MIDI/useCases';

import {
    type AudioGraphApplyResult,
    type AudioGraphCommandBatch,
    type AudioGraphMidiChannelEvent,
    type AudioGraphMidiChannelMessage,
    type AudioGraphScheduledMidiEvent,
} from '../../../models/AudioGraphBackend';
import {
    offlineMidiEventProjectorState,
    type OfflineClipControllerProjector,
} from '../../../repositories/offlineScheduler/offlineMidiEventProjectorState';
import { offlinePpqEndpointProjectorState } from '../../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { registeredParameterChase } from '../../registeredParameterChase';
import { armNativeLiveMidiWriter } from '../armNativeLiveMidiWriter';
import { disarmNativeLiveMidiWriter } from '../disarmNativeLiveMidiWriter';
import { entryChaseCommands } from '../entryChaseCommands';
import { isMidiNoteEvent } from '../isMidiNoteEvent';
import { nativeLiveGraphSession } from '../nativeLiveGraphSessionState';
import { nativeLiveMidiWriter } from '../nativeLiveMidiWriterState';
import { pumpNativeLiveMidiWriter } from '../pumpNativeLiveMidiWriter';

const TEMPO_BPM = 140;
const LOOP_START_BEAT = 2;
const LOOP_END_BEAT = 6;
const BLOCK_SECONDS = 0.125;
const HOSTED_INSTANCE_ID = 'hosted-instance';
const STRIP_ID = 'lead';
const DEVICE_ID = 'lead-instrument';
const SAMPLE_RATES = [44_100, 48_000] as const;
/** The strip's compensation delay as the session holds it, in seconds. */
const DELAYS: readonly (readonly [name: string, seconds: (sampleRate: number) => number])[] = [
    ['0 frames', () => 0],
    ['0.25 frame', (sampleRate) => 0.25 / sampleRate],
    ['0.5 frame', (sampleRate) => 0.5 / sampleRate],
    ['13.5 frames', (sampleRate) => 13.5 / sampleRate],
    ['5 ms', () => 0.005],
];
const SUSTAIN = 64;
const SOSTENUTO = 66;
const SOFT = 67;
const PEDALS = [SUSTAIN, SOSTENUTO, SOFT];
const REGISTERED_PARAMETER_CONTROLLERS = [6, 38, 96, 97, 98, 99, 100, 101];
const PITCH_BEND_CENTRE = 8192;
const DEFAULT_BEND_RANGE_SEMITONES = 2;
const APPLIED: AudioGraphApplyResult = {
    acceptance: 'accepted',
    application: 'applied',
    runtimeRevision: 1,
    reports: [],
};

const secondsAtBeat = (beat: number): number => (beat * 60) / TEMPO_BPM;
const frameAt = (seconds: number, sampleRate: number): number => Math.round(seconds * sampleRate);
const beatAtFrame = (frame: number, sampleRate: number): number => ((frame / sampleRate) * TEMPO_BPM) / 60;

type Mode = 'straight' | 'looped';
type Entry = 'play start' | 'locate';

type Case = Readonly<{
    sampleRate: number;
    delayName: string;
    delaySeconds: number;
    /** The delay as the engine's whole frames. */
    delayFrames: number;
    mode: Mode;
    loopStartFrame: number;
    loopEndFrame: number;
}>;

/* ── The instrument ─────────────────────────────────────────────────────── */

type ParameterValue = { msb: number; lsb: number; steps: number };
type ChannelParameters = {
    selected: 'rpn' | 'nrpn' | null;
    rpn: { msb: number | null; lsb: number | null };
    nrpn: { msb: number | null; lsb: number | null };
    values: Map<string, ParameterValue>;
};

/**
 * What a hosted instrument holds: the last value of each plain controller, the
 * three pedals (absent is up), the bend (absent is centre), channel pressure,
 * and the registered and non-registered parameters as a MIDI 1.0 machine keeps
 * them: a select names a parameter, a Data Entry sets its value, and a Data
 * Increment or Decrement moves it once each time it arrives (the bend range, RPN
 * 0, in whole semitones from the MIDI 1.0 default of 2; any other parameter as a
 * net count of steps since its Data Entry).
 */
type Instrument = {
    controllers: Map<string, number>;
    pedals: Map<string, number>;
    bends: Map<number, number>;
    pressure: Map<number, number>;
    parameters: Map<number, ChannelParameters>;
};

function freshInstrument(): Instrument {
    return { controllers: new Map(), pedals: new Map(), bends: new Map(), pressure: new Map(), parameters: new Map() };
}

function copyInstrument(instrument: Instrument): Instrument {
    return structuredClone(instrument);
}

function channelParameters(instrument: Instrument, channel: number): ChannelParameters {
    const existing = instrument.parameters.get(channel);
    if (existing) {
        return existing;
    }
    const created: ChannelParameters = {
        selected: null,
        rpn: { msb: null, lsb: null },
        nrpn: { msb: null, lsb: null },
        values: new Map(),
    };
    instrument.parameters.set(channel, created);
    return created;
}

function selectedParameter(parameters: ChannelParameters): string | null {
    if (parameters.selected === null) {
        return null;
    }
    const { msb, lsb } = parameters[parameters.selected];
    if (msb === null || lsb === null || (msb === 127 && lsb === 127)) {
        return null;
    }
    return `${parameters.selected}:${msb}:${lsb}`;
}

function applyRegisteredParameter(instrument: Instrument, channel: number, controller: number, value: number): void {
    const parameters = channelParameters(instrument, channel);
    if (controller === 101 || controller === 100) {
        parameters.selected = 'rpn';
        parameters.rpn = controller === 101 ? { ...parameters.rpn, msb: value } : { ...parameters.rpn, lsb: value };
        return;
    }
    if (controller === 99 || controller === 98) {
        parameters.selected = 'nrpn';
        parameters.nrpn = controller === 99 ? { ...parameters.nrpn, msb: value } : { ...parameters.nrpn, lsb: value };
        return;
    }
    const key = selectedParameter(parameters);
    if (key === null) {
        return;
    }
    const current = parameters.values.get(key) ?? {
        msb: key === 'rpn:0:0' ? DEFAULT_BEND_RANGE_SEMITONES : 0,
        lsb: 0,
        steps: 0,
    };
    if (controller === 6) {
        parameters.values.set(key, { msb: value, lsb: 0, steps: 0 });
        return;
    }
    if (controller === 38) {
        parameters.values.set(key, { ...current, lsb: value });
        return;
    }
    const step = controller === 96 ? 1 : -1;
    if (key === 'rpn:0:0') {
        parameters.values.set(key, { ...current, msb: Math.min(127, Math.max(0, current.msb + step)) });
        return;
    }
    parameters.values.set(key, { ...current, steps: current.steps + step });
}

function receive(instrument: Instrument, channel: number, message: AudioGraphMidiChannelMessage): void {
    if (message.kind === 'pitch-bend') {
        instrument.bends.set(channel, message.value);
        return;
    }
    if (message.kind === 'channel-pressure') {
        instrument.pressure.set(channel, message.value);
        return;
    }
    const { controller, value } = message;
    if (PEDALS.includes(controller)) {
        instrument.pedals.set(`${channel}:${controller}`, value);
        return;
    }
    if (REGISTERED_PARAMETER_CONTROLLERS.includes(controller)) {
        applyRegisteredParameter(instrument, channel, controller, value);
        return;
    }
    instrument.controllers.set(`${channel}:${controller}`, value);
}

function hear(instrument: Instrument, events: readonly AudioGraphScheduledMidiEvent[]): void {
    for (const event of events) {
        if (!isMidiNoteEvent(event)) {
            receive(instrument, event.channel, event.message);
        }
    }
}

/** The lifts a stop, a locate or a wrap owes each pedal stored playback (or a chase) pressed. */
function liftStoredPedals(instrument: Instrument): void {
    for (const key of instrument.pedals.keys()) {
        instrument.pedals.set(key, 0);
    }
}

function sortedEntries<V>(map: ReadonlyMap<string | number, V>): (readonly [string | number, V])[] {
    return [...map].sort(([left], [right]) => String(left).localeCompare(String(right)));
}

/** The instrument's state as one comparable value: an absent pedal reads as up and an absent bend as centre. */
function stateOf(instrument: Instrument) {
    return {
        controllers: sortedEntries(instrument.controllers),
        pedals: sortedEntries(instrument.pedals).filter(([, value]) => value !== 0),
        bends: sortedEntries(instrument.bends).filter(([, value]) => value !== PITCH_BEND_CENTRE),
        pressure: sortedEntries(instrument.pressure),
        parameters: sortedEntries(instrument.parameters).map(([channel, parameters]) => ({
            channel,
            selected: selectedParameter(parameters),
            values: sortedEntries(parameters.values),
        })),
    };
}

/* ── The stored stream ──────────────────────────────────────────────────── */

type StoredRow = Readonly<{ id: string; beat: number; controller?: number; value: number; bend?: true }>;

/**
 * The hosted track's stored rows, all on channel 0. Before the loop: a sustain
 * press, CC1 written twice, RPN 0 selected, its Data Entry and a bend. Inside
 * it: a Data Increment on the loop start's own beat, the sustain lifted, CC1
 * and the bend moved and moved back, a Data Decrement, and two presses near the
 * loop end, placed by the strip's delay: one whose delayed frame is the loop
 * end's last frame, and one whose delayed frame is the loop end itself, which
 * the delay carries over the seam to the next pass's loop start.
 */
function storedRows(sampleRate: number, delayFrames: number, loopEndFrame: number): StoredRow[] {
    return [
        ...leadInRows(sampleRate, delayFrames),
        ...stepBeforeLoopStartRows(sampleRate),
        ...loopStartFrameRows(sampleRate),
        ...loopedRows(sampleRate, delayFrames, loopEndFrame),
    ];
}

/**
 * A Data Increment written on the frame before the loop start. An entry whose
 * written frame lies before the loop start folds the lead-in through that frame
 * and plays none of it, so the step must be in the fold; with no delay the
 * entry at the loop start renders none of this frame and the step is folded
 * as any message before the first rendered frame.
 */
function stepBeforeLoopStartRows(sampleRate: number): StoredRow[] {
    const loopStartFrame = frameAt(secondsAtBeat(LOOP_START_BEAT), sampleRate);
    return [
        {
            id: 'increment-before-loop-start',
            beat: beatAtFrame(loopStartFrame - 1, sampleRate),
            controller: 96,
            value: 0,
        },
    ];
}

/**
 * An absolute controller on the loop start's own frame and another on the frame
 * before it, beside the Data Increment on each. With no delay the first rendered
 * frame of an entry at the loop start is the loop start itself, where the plain
 * entry rule and the lead-in clamp meet: the absolute write is folded, the step
 * on that frame is left to the store, and the frame before is folded whole.
 */
function loopStartFrameRows(sampleRate: number): StoredRow[] {
    const loopStartFrame = frameAt(secondsAtBeat(LOOP_START_BEAT), sampleRate);
    return [
        {
            id: 'cc-before-loop-start',
            beat: beatAtFrame(loopStartFrame - 1, sampleRate),
            controller: 5,
            value: 45,
        },
        { id: 'cc-on-loop-start', beat: beatAtFrame(loopStartFrame, sampleRate), controller: 4, value: 55 },
    ];
}

/**
 * Three rows written five frames into the delay's lead-in: that many frames
 * before the loop start the delay carries in, so they land five frames after
 * it. Only a delay deeper than five frames has such a row, and it is written
 * once, before the loop, so the stream stays loop-consistent.
 */
function leadInRows(sampleRate: number, delayFrames: number): StoredRow[] {
    const LEAD_IN_FRAMES = 5;
    if (delayFrames <= LEAD_IN_FRAMES) {
        return [];
    }
    const loopStartFrame = frameAt(secondsAtBeat(LOOP_START_BEAT), sampleRate);
    const beat = beatAtFrame(loopStartFrame - delayFrames + LEAD_IN_FRAMES, sampleRate);
    return [
        { id: 'lead-in-increment', beat, controller: 96, value: 0 },
        { id: 'lead-in-cc', beat, controller: 2, value: 77 },
        { id: 'lead-in-press', beat, controller: SOSTENUTO, value: 127 },
    ];
}

function loopedRows(sampleRate: number, delayFrames: number, loopEndFrame: number): StoredRow[] {
    return [
        { id: 'sustain-press', beat: 0.25, controller: SUSTAIN, value: 127 },
        { id: 'cc1-first', beat: 0.5, controller: 1, value: 40 },
        { id: 'rpn-msb', beat: 0.75, controller: 101, value: 0 },
        { id: 'rpn-lsb', beat: 0.75, controller: 100, value: 0 },
        { id: 'data-entry', beat: 1, controller: 6, value: 2 },
        { id: 'bend-first', beat: 1.25, value: 1000, bend: true },
        { id: 'cc1-second', beat: 1.5, controller: 1, value: 90 },
        { id: 'data-increment', beat: LOOP_START_BEAT, controller: 96, value: 0 },
        { id: 'sustain-lift', beat: 2.5, controller: SUSTAIN, value: 0 },
        { id: 'cc1-third', beat: 3, controller: 1, value: 60 },
        { id: 'bend-second', beat: 3.5, value: 2000, bend: true },
        { id: 'cc1-fourth', beat: 4, controller: 1, value: 90 },
        { id: 'bend-third', beat: 4.5, value: 1000, bend: true },
        { id: 'data-decrement', beat: 5, controller: 97, value: 0 },
        {
            id: 'press-on-the-last-frame',
            beat: beatAtFrame(loopEndFrame - delayFrames - 1, sampleRate),
            controller: SUSTAIN,
            value: 127,
        },
        {
            id: 'press-over-the-seam',
            beat: beatAtFrame(loopEndFrame - delayFrames, sampleRate),
            controller: SUSTAIN,
            value: 127,
        },
    ];
}

function writeStoredRows(rows: readonly StoredRow[]): void {
    const controllerRows: { id: string; controller: number; value: number; beat: number; channel: number }[] = [];
    const bendRows: { id: string; value: number; beat: number; channel: number }[] = [];
    for (const row of rows) {
        if (row.controller !== undefined) {
            controllerRows.push({
                id: row.id,
                controller: row.controller,
                value: row.value,
                beat: row.beat,
                channel: 0,
            });
        }
        if (row.bend) {
            bendRows.push({ id: row.id, value: row.value, beat: row.beat, channel: 0 });
        }
    }
    midiStore.set({
        probabilitySeed: 3,
        notesByClipId: {},
        ccByClipId: { [`${STRIP_ID}-clip`]: controllerRows },
        pitchBendByClipId: { [`${STRIP_ID}-clip`]: bendRows },
    });
}

function hostedStrip(): Track {
    return {
        ...createTrack({ id: STRIP_ID, name: STRIP_ID, kind: 'midi', withoutDefaultDevice: true }),
        devices: [
            {
                id: DEVICE_ID,
                name: 'external-plugin',
                type: 'external-plugin',
                bypassed: false,
                parameterValues: {},
                externalInstanceId: HOSTED_INSTANCE_ID,
            },
        ],
        clips: [
            {
                id: `${STRIP_ID}-clip`,
                name: `${STRIP_ID}-clip`,
                trackId: STRIP_ID,
                startBeat: 0,
                endBeat: 16,
                type: 'midi',
                fadeInBeats: 0,
                fadeOutBeats: 0,
                gain: 1,
                color: '#00ff00',
                locked: false,
                muted: false,
            },
        ],
    };
}

/* ── The engine's store ─────────────────────────────────────────────────── */

type EngineStore = { render: (fromFrame: number, toFrame: number) => AudioGraphScheduledMidiEvent[] };

/**
 * A store with the engine's persistence: entries are addressed by frame, a
 * frame's entries reach the instrument in the order they were scheduled, and a
 * render delivers the entries its frames cover, on every pass that covers them.
 */
function installEngineStore(sampleRate: number): EngineStore {
    let stored: AudioGraphScheduledMidiEvent[] = [];
    const frameOf = (event: AudioGraphScheduledMidiEvent): number => frameAt(event.time, sampleRate);
    nativeLiveGraphSession.backend = {
        backendId: 'hosted-chase-matches-continuous-play-spec',
        apply: (batch: AudioGraphCommandBatch) => {
            for (const command of batch.commands) {
                if (command.kind === 'clear-midi') {
                    const from = frameAt(command.fromTime, sampleRate);
                    const to = command.toTime === null ? Infinity : frameAt(command.toTime, sampleRate);
                    stored = stored.filter((event) => frameOf(event) < from || frameOf(event) >= to);
                }
                if (command.kind === 'schedule-midi') {
                    stored = [...stored, ...command.notes].sort((left, right) => frameOf(left) - frameOf(right));
                }
            }
            return Promise.resolve(APPLIED);
        },
        dispose: () => undefined,
    };
    return {
        render: (fromFrame, toFrame) =>
            stored.filter((event) => frameOf(event) >= fromFrame && frameOf(event) < toFrame),
    };
}

/** `admittedFromSeconds` is where the pass that renders after the edge enters: the armed position for a roll, the target for a locate. */
function chaseEvents(positionSeconds: number, admittedFromSeconds = positionSeconds): AudioGraphMidiChannelEvent[] {
    const events: AudioGraphMidiChannelEvent[] = [];
    for (const command of entryChaseCommands(positionSeconds, admittedFromSeconds)) {
        if (command.kind === 'chase-midi-channel') {
            events.push({ time: positionSeconds, channel: command.channel, message: command.message });
        }
    }
    return events;
}

function loopRegionFor(testCase: Case): typeof nativeLiveGraphSession.loopRegion {
    if (testCase.mode !== 'looped') {
        return null;
    }
    return { enabled: true, startSeconds: secondsAtBeat(LOOP_START_BEAT), endSeconds: secondsAtBeat(LOOP_END_BEAT) };
}

function installSession(testCase: Case): EngineStore {
    const store = installEngineStore(testCase.sampleRate);
    nativeLiveGraphSession.compensationDelaysByStripId = new Map([[STRIP_ID, testCase.delaySeconds]]);
    nativeLiveGraphSession.loopEnabled = testCase.mode === 'looped';
    nativeLiveGraphSession.loopRegion = loopRegionFor(testCase);
    writeStoredRows(storedRows(testCase.sampleRate, testCase.delayFrames, testCase.loopEndFrame));
    return store;
}

async function armAt(testCase: Case, positionSeconds: number): Promise<void> {
    await armNativeLiveMidiWriter({
        stripTracks: [hostedStrip()],
        attachedInstanceIds: new Set([HOSTED_INSTANCE_ID]),
        carriedStripIds: new Set([STRIP_ID]),
        sampleRate: testCase.sampleRate,
        positionSeconds,
    });
}

/* ── Continuous play ────────────────────────────────────────────────────── */

type ContinuousPlay = Readonly<{
    /** The state after each wanted frame's deliveries, the first time the playhead reaches it. */
    beforeAnyWrap: ReadonlyMap<number, Instrument>;
    /** The same, the first time the playhead reaches it after a loop wrap. */
    afterAWrap: ReadonlyMap<number, Instrument>;
}>;

async function playContinuously(testCase: Case, wanted: readonly number[]): Promise<ContinuousPlay> {
    const { sampleRate, loopStartFrame, loopEndFrame } = testCase;
    const looped = testCase.mode === 'looped';
    const store = installSession(testCase);
    const blockFrames = frameAt(BLOCK_SECONDS, sampleRate);
    const ascending = [...new Set(wanted)].sort((left, right) => left - right);
    const lastWanted = ascending.at(-1) ?? 0;
    const beforeAnyWrap = new Map<number, Instrument>();
    const afterAWrap = new Map<number, Instrument>();
    const instrument = freshInstrument();

    await armAt(testCase, 0);
    hear(instrument, chaseEvents(0));
    let position = 0;
    let wraps = 0;
    while (looped ? wraps < 2 : position <= lastWanted) {
        const end =
            looped && position < loopEndFrame ? Math.min(position + blockFrames, loopEndFrame) : position + blockFrames;
        const rendered = store.render(position, end);
        const snapshots = wraps === 0 ? beforeAnyWrap : afterAWrap;
        let heard = 0;
        for (const frame of ascending.filter((candidate) => candidate >= position && candidate < end)) {
            const through = rendered.findIndex((event) => frameAt(event.time, sampleRate) > frame);
            const upTo = through === -1 ? rendered.length : through;
            hear(instrument, rendered.slice(heard, upTo));
            heard = upTo;
            if (!snapshots.has(frame)) {
                snapshots.set(frame, copyInstrument(instrument));
            }
        }
        hear(instrument, rendered.slice(heard));
        if (looped && end >= loopEndFrame) {
            wraps += 1;
            liftStoredPedals(instrument);
            position = loopStartFrame;
        } else {
            position = end;
        }
        await pumpNativeLiveMidiWriter({
            positionSeconds: position / sampleRate,
            loopWraps: wraps,
            writerEpoch: nativeLiveMidiWriter.epoch,
        });
    }
    disarmNativeLiveMidiWriter();
    return { beforeAnyWrap, afterAWrap };
}

/* ── The grid ───────────────────────────────────────────────────────────── */

/** Where a stored row written at `noteFrame` sounds on a pass after a wrap: the delay wraps what it pushes past the loop end. */
function landingFrame(testCase: Case, noteFrame: number): number {
    const delayed = noteFrame + testCase.delayFrames;
    if (testCase.mode === 'straight' || noteFrame < testCase.loopStartFrame || delayed < testCase.loopEndFrame) {
        return delayed;
    }
    const loopFrames = testCase.loopEndFrame - testCase.loopStartFrame;
    return testCase.loopStartFrame + ((delayed - testCase.loopEndFrame) % loopFrames);
}

type Position = Readonly<{ frame: number; label: string }>;

function positionsOf(testCase: Case): Position[] {
    const { sampleRate, loopStartFrame, loopEndFrame } = testCase;
    const anchors: Position[] = storedRows(sampleRate, testCase.delayFrames, loopEndFrame).map((row) => ({
        frame: landingFrame(testCase, frameAt(secondsAtBeat(row.beat), sampleRate)),
        label: `the landing of ${row.id}`,
    }));
    anchors.push(
        { frame: loopStartFrame, label: 'the loop start' },
        { frame: loopEndFrame - 1, label: 'the loop end' }
    );
    const positions = new Map<number, string>();
    for (const anchor of anchors) {
        for (const [offset, relation] of [
            [-1, 'one frame before'],
            [0, 'on'],
            [1, 'one frame after'],
        ] as const) {
            const frame = anchor.frame + offset;
            const inside = testCase.mode === 'straight' ? frame >= 0 : frame >= loopStartFrame && frame < loopEndFrame;
            if (inside && !positions.has(frame)) {
                positions.set(frame, `${relation} ${anchor.label}`);
            }
        }
    }
    return [...positions].sort(([left], [right]) => left - right).map(([frame, label]) => ({ frame, label }));
}

/** Where a locate to `frame` leaves from: an earlier point of the same play, part of the state already set. */
function locateOrigin(frame: number): number {
    return Math.floor(frame / 2);
}

function casesOf(): Case[] {
    return SAMPLE_RATES.flatMap((sampleRate) =>
        DELAYS.flatMap(([delayName, seconds]) =>
            (['straight', 'looped'] as const).map((mode): Case => ({
                sampleRate,
                delayName,
                delaySeconds: seconds(sampleRate),
                delayFrames: frameAt(seconds(sampleRate), sampleRate),
                mode,
                loopStartFrame: frameAt(secondsAtBeat(LOOP_START_BEAT), sampleRate),
                loopEndFrame: frameAt(secondsAtBeat(LOOP_END_BEAT), sampleRate),
            }))
        )
    );
}

type GridPoint = Readonly<{ name: string; testCase: Case; position: Position; entry: Entry }>;

const GRID: readonly GridPoint[] = casesOf().flatMap((testCase) =>
    positionsOf(testCase).flatMap((position) =>
        (['play start', 'locate'] as const).map((entry): GridPoint => ({
            name:
                `${testCase.sampleRate} Hz, delay ${testCase.delayName}, ${testCase.mode}: ` +
                `${entry} at frame ${position.frame}, ${position.label}`,
            testCase,
            position,
            entry,
        }))
    )
);

const continuousByCase = new Map<Case, ContinuousPlay>();

async function continuousPlayOf(testCase: Case): Promise<ContinuousPlay> {
    const cached = continuousByCase.get(testCase);
    if (cached) {
        return cached;
    }
    const frames = positionsOf(testCase).map((position) => position.frame);
    const played = await playContinuously(testCase, [...frames, ...frames.map(locateOrigin)]);
    continuousByCase.set(testCase, played);
    return played;
}

/* ── The reference model ────────────────────────────────────────────────── */

/**
 * The state an entry at engine frame P owes, independent of the writer and of
 * the engine's store: every stored row written at or before frame P − D on the
 * linear timeline, applied in order to a fresh instrument. A looped entry whose
 * written frame lies before the loop start while P is at or past it (the delay
 * carries the lead-in into the loop) also takes the rows written before the
 * loop start, because the pass admits none of them to play.
 */
function linearStateAt(testCase: Case, positionFrame: number): Instrument {
    const { delayFrames, loopStartFrame } = testCase;
    const writtenFrame = positionFrame - delayFrames;
    const leadInCarried =
        testCase.mode === 'looped' && writtenFrame < loopStartFrame && loopStartFrame <= positionFrame;
    return stateWrittenThrough(testCase, leadInCarried ? loopStartFrame - 1 : writtenFrame);
}

/** Every stored row written at or before `lastFrame`, applied in order to a fresh instrument. */
function stateWrittenThrough(testCase: Case, lastFrame: number): Instrument {
    const { sampleRate, delayFrames } = testCase;
    const instrument = freshInstrument();
    const framed = storedRows(sampleRate, delayFrames, testCase.loopEndFrame).map((row) => ({
        row,
        frame: frameAt(secondsAtBeat(row.beat), sampleRate),
    }));
    const rows = framed.filter(({ frame }) => frame <= lastFrame).sort((left, right) => left.frame - right.frame);
    for (const { row } of rows) {
        if (row.controller !== undefined) {
            receive(instrument, 0, { kind: 'control-change', controller: row.controller, value: row.value });
        }
        if (row.bend) {
            receive(instrument, 0, { kind: 'pitch-bend', value: PITCH_BEND_CENTRE + row.value });
        }
    }
    return instrument;
}

/* ── The comparison ─────────────────────────────────────────────────────── */

const rollingProjector: NonNullable<typeof offlinePpqEndpointProjectorState.project> = ({
    startPpq,
    endPpq,
    sampleRate,
}) => {
    const startSamples = frameAt(secondsAtBeat(startPpq), sampleRate);
    const endSamples = frameAt(secondsAtBeat(endPpq), sampleRate);
    return {
        startSamples,
        endSamples,
        durationSamples: endSamples - startSamples,
        startSeconds: startSamples / sampleRate,
        endSeconds: endSamples / sampleRate,
        durationSeconds: (endSamples - startSamples) / sampleRate,
    };
};

/** Every stored row on the beat it was written at: one clip pass from beat zero. */
const projectClipControllers: OfflineClipControllerProjector = (input) =>
    input.controlChanges.map((row) => ({ ...row, closesClip: false }));

beforeEach(() => {
    disarmNativeLiveMidiWriter();
    offlinePpqEndpointProjectorState.project = rollingProjector;
    offlineMidiEventProjectorState.createProjector = () => (input) => input.events;
    offlineMidiEventProjectorState.selectProbability = () => true;
    offlineMidiEventProjectorState.projectClipControllers = projectClipControllers;
    offlineMidiEventProjectorState.projectChannelBend = projectChannelBend;
    registeredParameterChase.fill(projectChasedRegisteredParameters);
    nativeLiveGraphSession.rolling = true;
    nativeLiveGraphSession.pending = Promise.resolve();
    nativeLiveGraphSession.nativeChainByStripId = new Map([[STRIP_ID, [DEVICE_ID]]]);
});

afterEach(() => {
    disarmNativeLiveMidiWriter();
    nativeLiveGraphSession.backend = null;
    nativeLiveGraphSession.loopRegion = null;
    nativeLiveGraphSession.loopEnabled = false;
    nativeLiveGraphSession.compensationDelaysByStripId = new Map();
    nativeLiveGraphSession.nativeChainByStripId = new Map();
    offlinePpqEndpointProjectorState.project = null;
    offlineMidiEventProjectorState.createProjector = null;
    offlineMidiEventProjectorState.selectProbability = null;
    offlineMidiEventProjectorState.projectClipControllers = null;
    offlineMidiEventProjectorState.projectChannelBend = null;
});

/**
 * A far locate's re-arm lands after the first rendered frame, so the engine
 * drops that frame's stored messages as late and the chase is their only
 * carrier. These rows hold an absolute message on the first rendered frame (a
 * Data Entry behind a select written earlier; a controller on the loop start,
 * where the entry rule and the lead-in clamp meet), hand the instrument the
 * chase alone, and compare it to the linear timeline. A step on the loop
 * start's frame is lost with the rest of the frame, so that row compares
 * everything but the registered parameters.
 */
const FAR_LOCATE_ROWS = [
    { id: 'data-entry', comparesParameters: true },
    { id: 'cc-on-loop-start', comparesParameters: false },
] as const;

const FAR_LOCATE_POINTS = casesOf().flatMap((testCase) =>
    FAR_LOCATE_ROWS.flatMap((farRow) => {
        const row = storedRows(testCase.sampleRate, testCase.delayFrames, testCase.loopEndFrame).find(
            ({ id }) => id === farRow.id
        );
        if (!row) {
            throw new Error(`the stored rows lost ${farRow.id}`);
        }
        const rowFrame = frameAt(secondsAtBeat(row.beat), testCase.sampleRate);
        if (testCase.mode === 'looped' && rowFrame < testCase.loopStartFrame) {
            return [];
        }
        const frame = landingFrame(testCase, rowFrame);
        const name =
            `${testCase.sampleRate} Hz, delay ${testCase.delayName}, ${testCase.mode}: ` +
            `a chase alone at frame ${frame} carries ${farRow.id}`;
        return [[name, testCase, frame, farRow.comparesParameters] as const];
    })
);

/**
 * The pass is armed at A before the loop start and the roll lands at P at or
 * past it, with P - D still before the loop start. The pass enters from before
 * the loop and renders what was written from P - D, placed at P, so the chase
 * folds the plain state at P - D and a step written in [P - D, loopStart) is
 * applied once, by the pass.
 */
const LANDED_PAST_ARM_POINTS = casesOf()
    .filter((testCase) => testCase.mode === 'looped' && testCase.delayFrames > 5)
    .map((testCase) => {
        const landedFrame = testCase.loopStartFrame + 2;
        const name =
            `${testCase.sampleRate} Hz, delay ${testCase.delayName}: armed before the loop start, ` +
            `landed at frame ${landedFrame}`;
        return [name, testCase, landedFrame] as const;
    });

describe('a hosted instrument entered at a frame holds the state continuous play leaves there (#7685)', () => {
    it.each(LANDED_PAST_ARM_POINTS)('%s', async (_name, testCase, landedFrame) => {
        const store = installSession(testCase);
        const armedSeconds = (testCase.loopStartFrame - 10 + 0.3) / testCase.sampleRate;
        await armAt(testCase, armedSeconds);
        const landedSeconds = (landedFrame + 0.3) / testCase.sampleRate;
        const instrument = freshInstrument();
        hear(instrument, chaseEvents(landedSeconds, armedSeconds));
        const lastRenderedFrame = testCase.loopStartFrame + testCase.delayFrames - 1;
        hear(instrument, store.render(landedFrame, lastRenderedFrame + 1));

        expect(stateOf(instrument)).toEqual(
            stateOf(stateWrittenThrough(testCase, lastRenderedFrame - testCase.delayFrames))
        );
    });

    /**
     * A locate builds its chase inside the locate batch, while the pass armed
     * before the loop start is still the one in flight, and then re-arms at the
     * target. The pass that renders after it admits nothing written before the
     * loop start, so the chase folds everything written before it, steps
     * included.
     */
    it.each(LANDED_PAST_ARM_POINTS)('%s, then located there', async (_name, testCase, landedFrame) => {
        const store = installSession(testCase);
        await armAt(testCase, (testCase.loopStartFrame - 10 + 0.3) / testCase.sampleRate);
        const landedSeconds = (landedFrame + 0.3) / testCase.sampleRate;
        const chase = chaseEvents(landedSeconds, landedSeconds);
        await armAt(testCase, landedSeconds);
        const instrument = freshInstrument();
        hear(instrument, chase);
        const lastRenderedFrame = testCase.loopStartFrame + testCase.delayFrames - 1;
        hear(instrument, store.render(landedFrame, lastRenderedFrame + 1));

        expect(stateOf(instrument)).toEqual(stateOf(stateWrittenThrough(testCase, testCase.loopStartFrame - 1)));
    });

    it.each(FAR_LOCATE_POINTS)('%s', async (_name, testCase, frame, comparesParameters) => {
        installSession(testCase);
        const positionSeconds = (frame + 0.3) / testCase.sampleRate;
        await armAt(testCase, positionSeconds);
        const instrument = freshInstrument();
        hear(instrument, chaseEvents(positionSeconds));

        const held = stateOf(instrument);
        const owed = stateOf(linearStateAt(testCase, frame));
        expect(comparesParameters ? held : { ...held, parameters: [] }).toEqual(
            comparesParameters ? owed : { ...owed, parameters: [] }
        );
    });

    it('places every near-loop-end press on the frame its row names', () => {
        for (const testCase of casesOf()) {
            const rows = storedRows(testCase.sampleRate, testCase.delayFrames, testCase.loopEndFrame);
            const frames = rows
                .filter((row) => row.id.startsWith('press-'))
                .map((row) => frameAt(secondsAtBeat(row.beat), testCase.sampleRate) + testCase.delayFrames);
            expect(frames).toEqual([testCase.loopEndFrame - 1, testCase.loopEndFrame]);
        }
    });

    it.each(GRID.map((point) => [point.name, point] as const))('%s', async (_name, point) => {
        const { testCase, position, entry } = point;
        const played = await continuousPlayOf(testCase);
        const continuous = (testCase.mode === 'looped' ? played.afterAWrap : played.beforeAnyWrap).get(position.frame);
        const origin = played.beforeAnyWrap.get(locateOrigin(position.frame));
        if (!continuous || !origin) {
            throw new Error(`continuous play never reached frame ${position.frame} or its locate origin`);
        }

        const store = installSession(testCase);
        // A transport position is seconds, rarely on a whole frame: this one is a third of a frame past F.
        const positionSeconds = (position.frame + 0.3) / testCase.sampleRate;
        await armAt(testCase, positionSeconds);
        const instrument = entry === 'play start' ? freshInstrument() : copyInstrument(origin);
        if (entry === 'locate') {
            liftStoredPedals(instrument);
        }
        hear(instrument, chaseEvents(positionSeconds));
        hear(instrument, store.render(position.frame, position.frame + 1));

        // Just after a wrap the engine has lifted the pedals and the wrap's chase,
        // placed a delay late like every other stamp, has not landed yet, so
        // continuous play is briefly behind the linear timeline there.
        const afterWrapLag =
            testCase.mode === 'looped' &&
            position.frame >= testCase.loopStartFrame &&
            position.frame < testCase.loopStartFrame + testCase.delayFrames;
        const references = [linearStateAt(testCase, position.frame)];
        if (!afterWrapLag) {
            references.push(continuous);
        }

        expect(references.map((reference) => stateOf(reference))).toEqual(references.map(() => stateOf(instrument)));
    });
});
