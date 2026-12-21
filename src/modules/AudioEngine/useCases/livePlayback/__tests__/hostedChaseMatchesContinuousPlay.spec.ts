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
import {
    decodeRegisteredParameterState,
    projectChannelBend,
    projectChasedRegisteredParameters,
} from '#/modules/MIDI/useCases';

import {
    type AudioGraphApplyResult,
    type AudioGraphCommandBatch,
    type AudioGraphMidiChannelEvent,
    type AudioGraphMidiChannelMessage,
    type AudioGraphScheduledMidiEvent,
} from '../../../models/AudioGraphBackend';
import { registeredParameterChase } from '../../../ports/registeredParameterChase';
import { type OfflineClipControllerProjector } from '../../../repositories/offlineScheduler/offlineMidiEventProjectorState';
import { type OfflinePpqEndpointProjector } from '../../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { configureOfflineMidiEventProjection } from '../../configureOfflineMidiEventProjection';
import { configureOfflinePpqEndpointProjection } from '../../configureOfflinePpqEndpointProjection';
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
const EXPRESSION = 11;
const RESET_ALL_CONTROLLERS = 121;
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

/**
 * A parameter's value as bytes the instrument was written. A byte never written is
 * `undefined`, not 0; the bend range alone starts written, at the MIDI 1.0 default.
 * A step applied while the MSB was never written leaves the value `unknown`, until
 * a Data Entry MSB writes it.
 */
type ParameterValue = { msb: number | undefined; lsb: number | undefined; steps: number; unknown: boolean };
type SelectedKind = 'rpn' | 'nrpn';
type ChannelParameters = {
    selected: SelectedKind | null;
    /** The one number both banks share: a select of the other bank starts it over from zero, as the live input's own machine does. */
    msb: number;
    lsb: number;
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
    const created: ChannelParameters = { selected: null, msb: 0, lsb: 0, values: new Map() };
    instrument.parameters.set(channel, created);
    return created;
}

function selectedParameter(parameters: ChannelParameters): string | null {
    const { selected, msb, lsb } = parameters;
    if (selected === null || (msb === 127 && lsb === 127)) {
        return null;
    }
    return `${selected}:${msb}:${lsb}`;
}

function selectHalf(parameters: ChannelParameters, kind: SelectedKind, isMsb: boolean, value: number): void {
    if (parameters.selected !== kind) {
        parameters.msb = 0;
        parameters.lsb = 0;
    }
    parameters.selected = kind;
    if (isMsb) {
        parameters.msb = value;
    } else {
        parameters.lsb = value;
    }
}

function applyRegisteredParameter(instrument: Instrument, channel: number, controller: number, value: number): void {
    const parameters = channelParameters(instrument, channel);
    if (controller === 101 || controller === 100) {
        selectHalf(parameters, 'rpn', controller === 101, value);
        return;
    }
    if (controller === 99 || controller === 98) {
        selectHalf(parameters, 'nrpn', controller === 99, value);
        return;
    }
    const key = selectedParameter(parameters);
    if (key === null) {
        return;
    }
    const current: ParameterValue = parameters.values.get(key) ?? {
        msb: key === 'rpn:0:0' ? DEFAULT_BEND_RANGE_SEMITONES : undefined,
        lsb: key === 'rpn:0:0' ? 0 : undefined,
        steps: 0,
        unknown: false,
    };
    if (controller === 6) {
        parameters.values.set(key, { msb: value, lsb: 0, steps: 0, unknown: false });
        return;
    }
    if (controller === 38) {
        parameters.values.set(key, { ...current, lsb: value });
        return;
    }
    const step = controller === 96 ? 1 : -1;
    if (key === 'rpn:0:0') {
        parameters.values.set(key, { ...current, msb: Math.min(127, Math.max(0, (current.msb ?? 0) + step)) });
        return;
    }
    parameters.values.set(key, {
        ...current,
        steps: current.steps + step,
        unknown: current.unknown || current.msb === undefined,
    });
}

/** Controllers MIDI RP-015 leaves alone on Reset All Controllers: banks, volume, pan, sound controllers, effects depths and channel mode. */
function isExemptFromReset(controller: number): boolean {
    return (
        controller === 0 ||
        controller === 32 ||
        controller === 7 ||
        controller === 10 ||
        (controller >= 70 && controller <= 79) ||
        (controller >= 91 && controller <= 95) ||
        controller >= 120
    );
}

/**
 * MIDI RP-015: every covered controller the channel holds returns to its reset
 * value (expression 127, the rest 0), the pedals lift, the bend centres, pressure
 * zeroes, and the parameter selections null while the parameter data stays. A
 * controller the channel never held stays absent.
 */
function resetAllControllers(instrument: Instrument, channel: number): void {
    for (const key of instrument.controllers.keys()) {
        const [keyChannel, controller] = key.split(':').map(Number);
        if (controller === undefined) {
            throw new Error(`the controller key ${key} names no controller`);
        }
        if (keyChannel === channel && !isExemptFromReset(controller)) {
            instrument.controllers.set(key, controller === EXPRESSION ? 127 : 0);
        }
    }
    for (const key of instrument.pedals.keys()) {
        if (Number(key.split(':')[0]) === channel) {
            instrument.pedals.set(key, 0);
        }
    }
    if (instrument.bends.has(channel)) {
        instrument.bends.set(channel, PITCH_BEND_CENTRE);
    }
    if (instrument.pressure.has(channel)) {
        instrument.pressure.set(channel, 0);
    }
    const parameters = channelParameters(instrument, channel);
    parameters.selected = 'rpn';
    parameters.msb = 127;
    parameters.lsb = 127;
}

function receive(instrument: Instrument, channel: number, message: AudioGraphMidiChannelMessage): void {
    if (message.kind === 'control-change' && message.controller === RESET_ALL_CONTROLLERS) {
        resetAllControllers(instrument, channel);
        return;
    }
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
            selected: parameters.selected,
            msb: parameters.msb,
            lsb: parameters.lsb,
            values: sortedEntries(parameters.values),
        })),
    };
}

/* ── The stored stream ──────────────────────────────────────────────────── */

type StoredRow = Readonly<{
    id: string;
    beat: number;
    controller?: number;
    value: number;
    bend?: true;
    /** The row's MIDI channel; absent is channel 0. */
    channel?: number;
}>;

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
                channel: row.channel ?? 0,
            });
        }
        if (row.bend) {
            bendRows.push({ id: row.id, value: row.value, beat: row.beat, channel: row.channel ?? 0 });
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

function installSession(
    testCase: Case,
    rows: readonly StoredRow[] = storedRows(testCase.sampleRate, testCase.delayFrames, testCase.loopEndFrame)
): EngineStore {
    const store = installEngineStore(testCase.sampleRate);
    nativeLiveGraphSession.compensationDelaysByStripId = new Map([[STRIP_ID, testCase.delaySeconds]]);
    nativeLiveGraphSession.loopEnabled = testCase.mode === 'looped';
    nativeLiveGraphSession.loopRegion = loopRegionFor(testCase);
    writeStoredRows(rows);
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

function casesOf(delays: typeof DELAYS = DELAYS): Case[] {
    return SAMPLE_RATES.flatMap((sampleRate) =>
        delays.flatMap(([delayName, seconds]) =>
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
function stateWrittenThrough(
    testCase: Case,
    lastFrame: number,
    stored: readonly StoredRow[] = storedRows(testCase.sampleRate, testCase.delayFrames, testCase.loopEndFrame)
): Instrument {
    const { sampleRate } = testCase;
    const instrument = freshInstrument();
    const framed = stored.map((row) => ({
        row,
        frame: frameAt(secondsAtBeat(row.beat), sampleRate),
    }));
    const rows = framed.filter(({ frame }) => frame <= lastFrame).sort((left, right) => left.frame - right.frame);
    for (const { row } of rows) {
        const channel = row.channel ?? 0;
        if (row.controller !== undefined) {
            receive(instrument, channel, { kind: 'control-change', controller: row.controller, value: row.value });
        }
        if (row.bend) {
            receive(instrument, channel, { kind: 'pitch-bend', value: PITCH_BEND_CENTRE + row.value });
        }
    }
    return instrument;
}

/* ── The comparison ─────────────────────────────────────────────────────── */

const rollingProjector: OfflinePpqEndpointProjector = ({ startPpq, endPpq, sampleRate }) => {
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
    configureOfflinePpqEndpointProjection({ project: rollingProjector, resolveTempoAtBeat: () => TEMPO_BPM });
    registeredParameterChase.fill(projectChasedRegisteredParameters);
    configureOfflineMidiEventProjection({
        createProjector: () => (input) => input.events,
        selectProbability: () => true,
        createChordPitchProjector:
            () =>
            ({ pitch }) =>
                pitch,
        evaluateAutomationValue: () => null,
        projectClipControllers,
        projectChannelBend,
    });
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
});

/**
 * How far into a frame a transport position falls: the start, the lower half, the
 * middle and the upper half. The engine takes a position to the nearest frame.
 */
const POSITION_FRACTIONS = [0, 0.3, 0.5, 0.7] as const;

type PlacedPosition = Readonly<{ seconds: number; frame: number }>;

/**
 * The position that lands on `frame` at `fraction` of the way into a frame: the
 * upper half is the frame before, `fraction` in. The engine frame it takes is
 * worked out here, with `Math.round`, never through production code.
 */
function placedAt(frame: number, fraction: number, sampleRate: number): PlacedPosition {
    const seconds = (fraction >= 0.5 ? frame - 1 + fraction : frame + fraction) / sampleRate;
    return { seconds, frame: Math.round(seconds * sampleRate) };
}

/**
 * A far locate's re-arm lands after the first rendered frame, so the engine
 * drops that frame's stored messages as late. These rows hold an absolute
 * message on the first rendered frame, hand the instrument the chase alone, and
 * compare it to the linear timeline. A controller on the loop start, where the
 * entry rule and the lead-in clamp meet, is carried by the chase, which folds
 * every absolute message through that frame; it compares everything but the
 * registered parameters. A registered-family message (a Data Entry behind a
 * select written earlier) is not carried: the chase folds the registered
 * family only up to what the pass replays, so the frame's own message is the
 * pass's and is lost with the rest of the frame when the re-arm drops it, the
 * recorded limit. The chase alone then holds the state written one frame back.
 */
const FAR_LOCATE_ROWS = [
    { id: 'data-entry', comparesParameters: true, carries: 'leaves to the pass', framesBack: 1 },
    { id: 'cc-on-loop-start', comparesParameters: false, carries: 'carries', framesBack: 0 },
] as const;

const FAR_LOCATE_POINTS = casesOf().flatMap((testCase) =>
    FAR_LOCATE_ROWS.flatMap((farRow) =>
        POSITION_FRACTIONS.flatMap((fraction) => {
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
                `a chase alone at frame ${frame}, ${fraction} into it, ${farRow.carries} ${farRow.id}`;
            return [[name, testCase, frame, farRow.comparesParameters, fraction, farRow.framesBack] as const];
        })
    )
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
    .flatMap((testCase) =>
        POSITION_FRACTIONS.map((fraction) => {
            const landedFrame = testCase.loopStartFrame + 2;
            const name =
                `${testCase.sampleRate} Hz, delay ${testCase.delayName}: armed before the loop start, ` +
                `landed at frame ${landedFrame}, ${fraction} into it`;
            return [name, testCase, landedFrame, fraction] as const;
        })
    );

/* ── The entry-class grid ───────────────────────────────────────────────── */

/**
 * Every entry class the edge can find, derived from the musical rule alone: the
 * instrument ends holding the state continuous linear play had delivered to it
 * when the first event of the pass that renders after the edge plays. The pass is
 * rendered through a check frame F, and the instrument is compared with the
 * stored rows written through F - D on the linear timeline (the delay D carries
 * a row written at W to W + D). Nothing here calls the chase fold or the writer
 * for the reference; the subject is `entryChaseCommands` called with the arguments
 * the roll and the locate compute (the landed position and the position the pass
 * that renders after the edge is armed at), over the production writer.
 *
 * - A roll arms its pass at the asked-for position A, then lands at P at or after
 *   it (a projected roll lands later); the chase is built from that pass.
 * - A locate finds the pass armed at an origin O, builds its chase from it with
 *   the target as the entry, and re-arms at the target.
 *
 * A and O range over every class of position against the loop; P (the landed
 * position, or the target) over every frame within the delay and one frame of the
 * loop start and of the loop end. The instrument starts fresh, so a step applied
 * twice and a message missing both change its state.
 */
const ENTRY_GRID_DELAYS: typeof DELAYS = [
    ...DELAYS,
    ['1 frame', (sampleRate) => 1 / sampleRate],
    ['2 frames', (sampleRate) => 2 / sampleRate],
    ['3 frames', (sampleRate) => 3 / sampleRate],
];
/** Plain controllers no other row uses and the reset does not exempt. */
const CONTROLLER_POOL = [
    3,
    9,
    ...Array.from({ length: 20 }, (_, index) => 12 + index),
    ...Array.from({ length: 18 }, (_, index) => 102 + index),
];

function poolController(index: number): number {
    const controller = CONTROLLER_POOL[index % CONTROLLER_POOL.length];
    if (controller === undefined) {
        throw new Error('the controller pool is empty');
    }
    return controller;
}

/** Every frame within the delay and one frame of the loop start and of the loop end. */
function boundaryFrames(testCase: Case): number[] {
    const reach = testCase.delayFrames + 1;
    const frames = new Set<number>();
    for (const anchor of [testCase.loopStartFrame, testCase.loopEndFrame]) {
        for (let offset = -reach; offset <= reach; offset += 1) {
            frames.add(anchor + offset);
        }
    }
    return [...frames].sort((left, right) => left - right);
}

/**
 * One row written on each boundary frame, its controller and value distinct from
 * its neighbours' so a message missing or applied twice shows, with a Data
 * Increment and a Data Decrement among them.
 */
function denseRows(testCase: Case): StoredRow[] {
    return boundaryFrames(testCase).map((frame, index): StoredRow => {
        const beat = beatAtFrame(frame, testCase.sampleRate);
        if (index % 5 === 0) {
            return { id: `dense-increment-${frame}`, beat, controller: 96, value: 0 };
        }
        if (index % 5 === 3) {
            return { id: `dense-decrement-${frame}`, beat, controller: 97, value: 0 };
        }
        return { id: `dense-cc-${frame}`, beat, controller: poolController(index), value: 1 + (index % 127) };
    });
}

/** A Reset All Controllers before the loop and one inside it, each with a later write and a fresh RPN 0 select. */
function resetRows(): StoredRow[] {
    return [
        { id: 'reset-early', beat: 1.9, controller: RESET_ALL_CONTROLLERS, value: 0 },
        { id: 'cc1-after-early-reset', beat: 1.92, controller: 1, value: 33 },
        { id: 'rpn-msb-after-early-reset', beat: 1.94, controller: 101, value: 0 },
        { id: 'rpn-lsb-after-early-reset', beat: 1.94, controller: 100, value: 0 },
        { id: 'reset-late', beat: 5.4, controller: RESET_ALL_CONTROLLERS, value: 0 },
        { id: 'cc1-after-late-reset', beat: 5.42, controller: 1, value: 44 },
        { id: 'rpn-msb-after-late-reset', beat: 5.44, controller: 101, value: 0 },
        { id: 'rpn-lsb-after-late-reset', beat: 5.44, controller: 100, value: 0 },
    ];
}

function entryGridRows(testCase: Case): StoredRow[] {
    return [
        ...storedRows(testCase.sampleRate, testCase.delayFrames, testCase.loopEndFrame),
        ...denseRows(testCase),
        ...resetRows(),
    ];
}

/** Where the pass in flight (a locate) or the pass the roll arms sits against the loop. */
function entryOrigins(testCase: Case): readonly (readonly [label: string, frame: number])[] {
    const { loopStartFrame, loopEndFrame, delayFrames } = testCase;
    return [
        ['well before the loop', loopStartFrame - delayFrames - 40],
        ['one frame before the loop', loopStartFrame - 1],
        ['in the lead-in window', loopStartFrame + Math.floor(delayFrames / 2)],
        ['inside the loop', loopStartFrame + 5000],
        ['at the loop end', loopEndFrame],
        ['past the loop end', loopEndFrame + delayFrames + 2],
    ];
}

/**
 * After the pass's first rendered event, and before the wrap the pass would make:
 * a looping pass wraps at the loop end, so the check stops on its last frame.
 */
function checkFrameOf(testCase: Case, landedFrame: number): number {
    const through = landedFrame + testCase.delayFrames;
    if (testCase.mode === 'looped' && landedFrame < testCase.loopEndFrame) {
        return Math.min(through, testCase.loopEndFrame - 1);
    }
    return through;
}

type EntryGridTally = { points: number; failed: number; byClass: Record<string, number>; first: string[] };

const STATE_PARTS = ['controllers', 'pedals', 'bends', 'pressure', 'parameters'] as const;

function differingParts(held: ReturnType<typeof stateOf>, owed: ReturnType<typeof stateOf>): string[] {
    return STATE_PARTS.filter((part) => JSON.stringify(held[part]) !== JSON.stringify(owed[part])).map(
        (part) => `${part} held ${JSON.stringify(held[part])} owed ${JSON.stringify(owed[part])}`
    );
}

async function checkEntryGrid(testCase: Case, tally: EntryGridTally, fraction: number): Promise<void> {
    const rows = entryGridRows(testCase);
    const store = installSession(testCase, rows);
    const { sampleRate, delayFrames } = testCase;
    const place = (frame: number): PlacedPosition => placedAt(frame, fraction, sampleRate);
    const frames = boundaryFrames(testCase);
    const owedByWrittenFrame = new Map<number, ReturnType<typeof stateOf>>();

    function owedThrough(writtenFrame: number): ReturnType<typeof stateOf> {
        const cached = owedByWrittenFrame.get(writtenFrame);
        if (cached) {
            return cached;
        }
        const owed = stateOf(stateWrittenThrough(testCase, writtenFrame, rows));
        owedByWrittenFrame.set(writtenFrame, owed);
        return owed;
    }

    function judge(
        className: string,
        landedFrame: number,
        when: string,
        instrument: Instrument,
        writtenFrame: number
    ): void {
        tally.points += 1;
        const held = stateOf(instrument);
        const owed = owedThrough(writtenFrame);
        if (JSON.stringify(held) === JSON.stringify(owed)) {
            return;
        }
        tally.failed += 1;
        tally.byClass[className] = (tally.byClass[className] ?? 0) + 1;
        if (tally.first.length < 6) {
            tally.first.push(
                `${testCase.sampleRate} Hz, delay ${testCase.delayName}, ${testCase.mode}: ${className}, ` +
                    `landed at frame ${landedFrame} (position ${fraction} into a frame), ${when}, ` +
                    `differs in ${differingParts(held, owed).join(', ')}`
            );
        }
    }

    /** The first frame at or after the landing that the store delivers on, or `null` when it delivers none. */
    function firstRenderedFrame(landedFrame: number): number | null {
        const first = store.render(landedFrame, Number.POSITIVE_INFINITY).at(0);
        return first ? frameAt(first.time, sampleRate) : null;
    }

    /**
     * The instrument must hold the linear state just before the pass's first
     * rendered event plays (what the chase alone carried there) and at the check
     * frame after it.
     */
    function judgeEntry(className: string, landedFrame: number, chase: readonly AudioGraphMidiChannelEvent[]): void {
        const checkFrame = checkFrameOf(testCase, landedFrame);
        const first = firstRenderedFrame(landedFrame);
        if (first !== null && first > landedFrame && first <= checkFrame) {
            const beforeFirst = freshInstrument();
            hear(beforeFirst, chase);
            judge(className, landedFrame, 'before its first rendered event', beforeFirst, first - 1 - delayFrames);
        }
        const atCheck = freshInstrument();
        hear(atCheck, chase);
        hear(atCheck, store.render(landedFrame, checkFrame + 1));
        judge(className, landedFrame, 'at the check frame', atCheck, checkFrame - delayFrames);
    }

    const locateChases = new Map<number, { originLabel: string; chase: AudioGraphMidiChannelEvent[] }[]>();
    for (const [originLabel, originFrame] of entryOrigins(testCase)) {
        const origin = place(originFrame);
        await armAt(testCase, origin.seconds);
        for (const frame of frames) {
            const chases = locateChases.get(frame) ?? [];
            const target = place(frame);
            chases.push({ originLabel, chase: chaseEvents(target.seconds, target.seconds) });
            locateChases.set(frame, chases);
        }
        // A pass that wraps at the loop end never lands the roll past it.
        const wraps = testCase.mode === 'looped' && origin.frame < testCase.loopEndFrame;
        const landings = frames
            .map(place)
            .filter((landed) => landed.frame >= origin.frame && (!wraps || landed.frame < testCase.loopEndFrame));
        const landedByFrame = new Map([origin, ...landings].map((landed) => [landed.frame, landed] as const));
        for (const landed of landedByFrame.values()) {
            judgeEntry(`roll armed ${originLabel}`, landed.frame, chaseEvents(landed.seconds, origin.seconds));
        }
    }
    for (const [frame, chases] of locateChases) {
        const target = place(frame);
        await armAt(testCase, target.seconds);
        for (const { originLabel, chase } of chases) {
            judgeEntry(`locate from a pass armed ${originLabel}`, target.frame, chase);
        }
    }
}

/* ── The entry frame's registered-parameter messages ────────────────────── */

/** One message each: both halves of an NRPN and of an RPN select, a Data Entry MSB and LSB, a Data Increment and Decrement and a Reset All Controllers. */
type FrameMessage = 'cc99' | 'cc98' | 'cc101' | 'cc100' | 'data' | 'dataLsb' | 'step' | 'decrement' | 'reset';
const FRAME_MESSAGES: readonly FrameMessage[] = [
    'cc99',
    'cc98',
    'cc101',
    'cc100',
    'data',
    'dataLsb',
    'step',
    'decrement',
    'reset',
];

/** Every ordered sequence of one to three messages, repetition allowed: 9 + 81 + 729. */
function sequencesUpTo(length: number): FrameMessage[][] {
    let level: FrameMessage[][] = [[]];
    const all: FrameMessage[][] = [];
    for (let size = 1; size <= length; size += 1) {
        level = level.flatMap((prefix) => FRAME_MESSAGES.map((message) => [...prefix, message]));
        all.push(...level);
    }
    return all;
}

const ENTRY_FRAME_SEQUENCES = sequencesUpTo(3);

type SelectedParameter = Readonly<{
    msbController: number;
    lsbController: number;
    msb: number;
    lsb: number;
    data: number;
    /** A Data Entry LSB written after the MSB, when the history gives one. */
    dataLsb?: number;
}>;

/** Channel 0 holds RPN 2:1 with data, then NRPN 1:2 with data, so a half of either select names another parameter. */
const CHANNEL_ZERO_HISTORY: readonly SelectedParameter[] = [
    { msbController: 101, lsbController: 100, msb: 2, lsb: 1, data: 7 },
    { msbController: 99, lsbController: 98, msb: 1, lsb: 2, data: 10 },
];
/** Channel 0 holds NRPN 1:2 with data, then the bend range (RPN 0:0) with a Data Entry MSB and LSB. */
const CHANNEL_ZERO_BEND_RANGE_HISTORY: readonly SelectedParameter[] = [
    ...CHANNEL_ZERO_HISTORY.slice(1),
    { msbController: 101, lsbController: 100, msb: 0, lsb: 0, data: 5, dataLsb: 9 },
];
/** Channel 1 holds NRPN 9:4 with data. */
const CHANNEL_ONE_HISTORY: readonly SelectedParameter[] = [
    { msbController: 99, lsbController: 98, msb: 9, lsb: 4, data: 20 },
];

function beatOnItsFrame(testCase: Case, beat: number): number {
    return beatAtFrame(frameAt(secondsAtBeat(beat), testCase.sampleRate), testCase.sampleRate);
}

/** Each parameter selected, then given data when `withData`, a quarter beat apart before the entry frame, on `channel`. */
function frameHistoryRows(
    testCase: Case,
    channel: number,
    history: readonly SelectedParameter[],
    withData: boolean
): StoredRow[] {
    return history.flatMap(({ msbController, lsbController, msb, lsb, data, dataLsb }, index): StoredRow[] => {
        const selectBeat = beatOnItsFrame(testCase, 0.5 + index * 0.5);
        const dataBeat = beatOnItsFrame(testCase, 0.75 + index * 0.5);
        const dataLsbBeat = beatOnItsFrame(testCase, 0.85 + index * 0.5);
        const select: StoredRow[] = [
            { id: `history-${channel}-${index}-msb`, beat: selectBeat, controller: msbController, value: msb, channel },
            { id: `history-${channel}-${index}-lsb`, beat: selectBeat, controller: lsbController, value: lsb, channel },
        ];
        if (!withData) {
            return select;
        }
        const entry: StoredRow[] = [
            { id: `history-${channel}-${index}-data`, beat: dataBeat, controller: 6, value: data, channel },
        ];
        if (dataLsb !== undefined) {
            entry.push({
                id: `history-${channel}-${index}-data-lsb`,
                beat: dataLsbBeat,
                controller: 38,
                value: dataLsb,
                channel,
            });
        }
        return [...select, ...entry];
    });
}

/**
 * Every parameter a sequence's select halves name, from the selection a channel
 * holds before the frame: each half of each select, each Reset All Controllers
 * (which nulls the selection) and every intermediate selection between them.
 */
function reachableParameters(start: SelectedParameter): string[] {
    const kind = start.msbController === 101 ? 'rpn' : 'nrpn';
    const reached = new Set<string>();
    for (const sequence of ENTRY_FRAME_SEQUENCES) {
        const probe: ChannelParameters = { selected: kind, msb: start.msb, lsb: start.lsb, values: new Map() };
        for (const [index, message] of sequence.entries()) {
            const { controller, value } = FRAME_MESSAGE_CONTROLS[message](index);
            if (controller === RESET_ALL_CONTROLLERS) {
                probe.selected = 'rpn';
                probe.msb = 127;
                probe.lsb = 127;
            } else if (controller === 101 || controller === 100) {
                selectHalf(probe, 'rpn', controller === 101, value);
            } else if (controller === 99 || controller === 98) {
                selectHalf(probe, 'nrpn', controller === 99, value);
            }
            const parameter = selectedParameter(probe);
            if (parameter !== null) {
                reached.add(parameter);
            }
        }
    }
    return [...reached].sort();
}

/**
 * A Data Entry MSB for each parameter in `keys`, written before the history, on
 * `channel`, so that a step or a Data Entry LSB the frame addresses finds a value
 * the channel had written. Each row has a beat of its own.
 */
function anchorRows(testCase: Case, channel: number, keys: readonly string[]): StoredRow[] {
    return keys.flatMap((key, index): StoredRow[] => {
        const [kind, msb, lsb] = key.split(':');
        const [msbController, lsbController] = kind === 'rpn' ? [101, 100] : [99, 98];
        const beatOf = (offset: number): number => beatOnItsFrame(testCase, 0.01 + (index * 3 + offset) * 0.001);
        return [
            {
                id: `anchor-${channel}-${key}-msb`,
                beat: beatOf(0),
                controller: msbController,
                value: Number(msb),
                channel,
            },
            {
                id: `anchor-${channel}-${key}-lsb`,
                beat: beatOf(1),
                controller: lsbController,
                value: Number(lsb),
                channel,
            },
            { id: `anchor-${channel}-${key}-data`, beat: beatOf(2), controller: 6, value: 70 + (index % 50), channel },
        ];
    });
}

/** The controller and value each message writes at its place in the sequence. */
const FRAME_MESSAGE_CONTROLS: Record<FrameMessage, (index: number) => { controller: number; value: number }> = {
    cc99: () => ({ controller: 99, value: 5 }),
    cc98: (index) => ({ controller: 98, value: 3 + index }),
    cc101: () => ({ controller: 101, value: 3 }),
    cc100: (index) => ({ controller: 100, value: 4 + index }),
    data: (index) => ({ controller: 6, value: 40 + index }),
    dataLsb: (index) => ({ controller: 38, value: 60 + index }),
    step: () => ({ controller: 96, value: 0 }),
    decrement: () => ({ controller: 97, value: 0 }),
    reset: () => ({ controller: RESET_ALL_CONTROLLERS, value: 0 }),
};

/**
 * The sequence written on channel 0's entry frame, in order, one row per message.
 * Each select half carries a value other than the pre-frame selection's, so a
 * half-changed selection is a parameter of its own, and each data entry another value.
 */
function sequenceRows(sequence: readonly FrameMessage[], frame: number, testCase: Case): StoredRow[] {
    const beat = beatAtFrame(frame, testCase.sampleRate);
    return sequence.map((message, index): StoredRow => {
        const { controller, value } = FRAME_MESSAGE_CONTROLS[message](index);
        return { id: `frame-${index}-${message}`, beat, controller, value };
    });
}

/** Channel 1's fixed entry frame: a whole select, then data, so its chase keeps the frame's own selection. */
function channelOneFrameRows(frame: number, testCase: Case): StoredRow[] {
    const beat = beatAtFrame(frame, testCase.sampleRate);
    return [
        { id: 'frame-ch1-msb', beat, controller: 99, value: 6, channel: 1 },
        { id: 'frame-ch1-lsb', beat, controller: 98, value: 7, channel: 1 },
        { id: 'frame-ch1-data', beat, controller: 6, value: 33, channel: 1 },
    ];
}

function entryFramePoint(
    sampleRate: number,
    delayName: string,
    mode: Mode,
    frameOf: (testCase: Case) => number
): readonly [string, Case, number] {
    const testCase = casesOf().find(
        (candidate) =>
            candidate.sampleRate === sampleRate && candidate.delayName === delayName && candidate.mode === mode
    );
    if (!testCase) {
        throw new Error(`the grid has no ${sampleRate} Hz, ${delayName}, ${mode} case`);
    }
    const frame = frameOf(testCase);
    return [`${sampleRate} Hz, delay ${delayName}, ${mode}, written frame ${frame}`, testCase, frame];
}

const ENTRY_FRAME_SEQUENCE_POINTS = [
    entryFramePoint(48_000, '0 frames', 'straight', (testCase) => frameAt(secondsAtBeat(3), testCase.sampleRate)),
    entryFramePoint(48_000, '0 frames', 'looped', (testCase) => testCase.loopStartFrame),
    entryFramePoint(48_000, '13.5 frames', 'straight', (testCase) => frameAt(secondsAtBeat(3), testCase.sampleRate)),
] as const;

/**
 * What the frame's sequences are compared under. Anchored: every parameter a
 * select half can reach holds a Data Entry MSB before the frame, on both channels,
 * and the instrument must end in the state continuous play leaves it in, whole.
 * Unanchored: no parameter the frame can reach holds a Data Entry before it (the
 * pre-frame selects stand), so a step the frame applies leaves a value unknown and
 * a byte may be one continuous play never wrote. The chase must then write no byte
 * continuous play never wrote, and every byte both wrote must agree.
 */
type EntryFrameVariant = Readonly<{
    name: string;
    anchored: boolean;
    /** Channel 0 has no row before the frame at all: its first select starts from a fresh channel. */
    freshChannelZero: boolean;
    /** Channel 0 selects its last history parameter again after that parameter's data, with no data after it. */
    reselectChannelZero: boolean;
    /** Channel 0's last pre-frame selection is the bend range (RPN 0:0), with a Data Entry MSB and LSB written to it. */
    bendRangeChannelZero: boolean;
    /** What differs between the instrument and the state continuous play owes, one entry each. */
    differences: (held: Instrument, owed: Instrument) => string[];
}>;

function parameterWrites(held: Instrument, owed: Instrument): string[] {
    const differences: string[] = [];
    for (const [channel, heldParameters] of held.parameters) {
        const owedValues = owed.parameters.get(channel)?.values;
        for (const [key, heldValue] of heldParameters.values) {
            const owedValue = owedValues?.get(key);
            for (const byte of ['msb', 'lsb'] as const) {
                if (heldValue[byte] !== undefined && owedValue?.[byte] === undefined) {
                    differences.push(
                        `channel ${channel} ${key} ${byte} written ${heldValue[byte]}, never by continuous play`
                    );
                } else if (
                    owedValue &&
                    heldValue[byte] !== owedValue[byte] &&
                    !heldValue.unknown &&
                    !owedValue.unknown
                ) {
                    differences.push(
                        `channel ${channel} ${key} ${byte} held ${String(heldValue[byte])} owed ${String(owedValue[byte])}`
                    );
                }
            }
            if (owedValue && !heldValue.unknown && !owedValue.unknown && heldValue.steps !== owedValue.steps) {
                differences.push(`channel ${channel} ${key} steps held ${heldValue.steps} owed ${owedValue.steps}`);
            }
        }
    }
    return differences;
}

/** Each parameter whose value the two instruments hold differently. */
function valueDifferences(held: Instrument, owed: Instrument): string[] {
    const differences: string[] = [];
    for (const channel of new Set([...held.parameters.keys(), ...owed.parameters.keys()])) {
        const heldValues = held.parameters.get(channel)?.values ?? new Map<string, ParameterValue>();
        const owedValues = owed.parameters.get(channel)?.values ?? new Map<string, ParameterValue>();
        for (const key of new Set([...heldValues.keys(), ...owedValues.keys()])) {
            if (JSON.stringify(heldValues.get(key)) !== JSON.stringify(owedValues.get(key))) {
                differences.push(
                    `channel ${channel} ${key} held ${JSON.stringify(heldValues.get(key))} owed ${JSON.stringify(owedValues.get(key))}`
                );
            }
        }
    }
    return differences;
}

function withoutParameterValues(instrument: Instrument): ReturnType<typeof stateOf> {
    const state = stateOf(instrument);
    return { ...state, parameters: state.parameters.map((parameters) => ({ ...parameters, values: [] })) };
}

function wholeStateDifferences(held: Instrument, owed: Instrument): string[] {
    if (JSON.stringify(stateOf(held)) === JSON.stringify(stateOf(owed))) {
        return [];
    }
    return ['the state differs', ...valueDifferences(held, owed)];
}

function writtenByteDifferences(held: Instrument, owed: Instrument): string[] {
    const writes = parameterWrites(held, owed);
    if (JSON.stringify(withoutParameterValues(held)) === JSON.stringify(withoutParameterValues(owed))) {
        return writes;
    }
    return ['selection or another part of the state differs', ...writes];
}

const ENTRY_FRAME_VARIANTS: readonly EntryFrameVariant[] = [
    {
        name: 'anchored',
        anchored: true,
        freshChannelZero: false,
        reselectChannelZero: false,
        bendRangeChannelZero: false,
        differences: wholeStateDifferences,
    },
    {
        name: 'unanchored',
        anchored: false,
        freshChannelZero: false,
        reselectChannelZero: false,
        bendRangeChannelZero: false,
        differences: writtenByteDifferences,
    },
    {
        name: 'fresh',
        anchored: false,
        freshChannelZero: true,
        reselectChannelZero: false,
        bendRangeChannelZero: false,
        differences: writtenByteDifferences,
    },
    // Unanchored, so compared by written bytes: a step on a parameter that never held a Data Entry MSB leaves its value unknown, and the store here holds both passes' copies of the loop start frame.
    {
        name: 'reselected',
        anchored: false,
        freshChannelZero: false,
        reselectChannelZero: true,
        bendRangeChannelZero: false,
        differences: writtenByteDifferences,
    },
    {
        name: 'bend range',
        anchored: false,
        freshChannelZero: false,
        reselectChannelZero: false,
        bendRangeChannelZero: true,
        differences: writtenByteDifferences,
    },
    // The bend range selected again after its data: the decoder then holds no data byte, so the chase re-sends none.
    {
        name: 'bend range reselected',
        anchored: false,
        freshChannelZero: false,
        reselectChannelZero: true,
        bendRangeChannelZero: true,
        differences: writtenByteDifferences,
    },
];

/** The last history parameter's whole select, again, after its data. */
function reselectRows(testCase: Case, history: readonly SelectedParameter[]): StoredRow[] {
    const last = history.at(-1);
    if (!last) {
        throw new Error('a channel history holds no parameter');
    }
    const beat = beatOnItsFrame(testCase, 0.5 + history.length * 0.5);
    return [
        { id: 'reselect-0-msb', beat, controller: last.msbController, value: last.msb, channel: 0 },
        { id: 'reselect-0-lsb', beat, controller: last.lsbController, value: last.lsb, channel: 0 },
    ];
}

function channelZeroHistoryOf(variant: EntryFrameVariant): readonly SelectedParameter[] {
    return variant.bendRangeChannelZero ? CHANNEL_ZERO_BEND_RANGE_HISTORY : CHANNEL_ZERO_HISTORY;
}

/** The pre-frame rows of both channels: the anchors when `anchored`, then each channel's history. */
function preFrameRows(testCase: Case, variant: EntryFrameVariant): StoredRow[] {
    const anchors = (channel: number, history: readonly SelectedParameter[], own: readonly string[]): StoredRow[] => {
        if (!variant.anchored) {
            return [];
        }
        const last = history.at(-1);
        if (!last) {
            throw new Error('a channel history holds no parameter');
        }
        const historyKeys = history.map(
            ({ msbController, msb, lsb }) => `${msbController === 101 ? 'rpn' : 'nrpn'}:${msb}:${lsb}`
        );
        const reached = [...reachableParameters(last), ...own];
        return anchorRows(
            testCase,
            channel,
            reached.filter((key, index) => reached.indexOf(key) === index && !historyKeys.includes(key))
        );
    };
    const history = channelZeroHistoryOf(variant);
    const channelZero: StoredRow[] = [];
    if (!variant.freshChannelZero) {
        channelZero.push(
            ...anchors(0, history, []),
            ...frameHistoryRows(
                testCase,
                0,
                history,
                variant.anchored || variant.reselectChannelZero || variant.bendRangeChannelZero
            )
        );
    }
    if (variant.reselectChannelZero) {
        channelZero.push(...reselectRows(testCase, history));
    }
    return [
        ...channelZero,
        ...anchors(1, CHANNEL_ONE_HISTORY, ['nrpn:6:7']),
        ...frameHistoryRows(testCase, 1, CHANNEL_ONE_HISTORY, variant.anchored),
    ];
}

type ChannelController = Readonly<{ channel: number; controller: number; value: number }>;

/**
 * The controller messages a decoder reads. A Reset All Controllers nulls the
 * selection (RP-015) and keeps the data, which the decoder takes as the Null
 * RPN's two selects, as the chase's own fold of a reset does.
 */
function decoderMessages(channel: number, message: AudioGraphMidiChannelMessage): ChannelController[] {
    if (message.kind !== 'control-change') {
        return [];
    }
    if (message.controller === RESET_ALL_CONTROLLERS) {
        return [
            { channel, controller: 101, value: 127 },
            { channel, controller: 100, value: 127 },
        ];
    }
    return [{ channel, controller: message.controller, value: message.value }];
}

/** Each channel's decoder state after `messages`, in order, through the MIDI module's own machine. */
function decodedByChannel(messages: readonly ChannelController[]): Map<number, string> {
    const channels = [...new Set(messages.map(({ channel }) => channel))].sort((left, right) => left - right);
    return new Map(
        channels.map((channel) => [
            channel,
            JSON.stringify(decodeRegisteredParameterState(messages.filter((message) => message.channel === channel))),
        ])
    );
}

/** What the decoder holds after the instrument's messages differs from what continuous play leaves it, per channel. */
function decoderDifferences(heard: readonly ChannelController[], continuous: readonly ChannelController[]): string[] {
    const held = decodedByChannel(heard);
    const owed = decodedByChannel(continuous);
    const fresh = JSON.stringify(decodeRegisteredParameterState([]));
    return [...new Set([...held.keys(), ...owed.keys()])].flatMap((channel) => {
        const heldState = held.get(channel) ?? fresh;
        const owedState = owed.get(channel) ?? fresh;
        return heldState === owedState ? [] : [`channel ${channel} decoder held ${heldState} owed ${owedState}`];
    });
}

/** The controller rows written through `writtenFrame`, in the order continuous play delivers them. */
function continuousDecoderMessages(
    testCase: Case,
    writtenFrame: number,
    rows: readonly StoredRow[]
): ChannelController[] {
    const placed = rows.map((row) => ({ row, frame: frameAt(secondsAtBeat(row.beat), testCase.sampleRate) }));
    const written = placed.filter(({ frame }) => frame <= writtenFrame).sort((left, right) => left.frame - right.frame);
    return written.flatMap(({ row }) => decoderMessagesOfRow(row));
}

function decoderMessagesOfRow(row: StoredRow): ChannelController[] {
    if (row.controller === undefined) {
        return [];
    }
    return decoderMessages(row.channel ?? 0, { kind: 'control-change', controller: row.controller, value: row.value });
}

type EntryFrameFailures = Readonly<{ instrument: string[]; decoder: string[] }>;

async function entryFrameFailures(
    testCase: Case,
    writtenFrame: number,
    variant: EntryFrameVariant,
    sequences: readonly (readonly FrameMessage[])[] = ENTRY_FRAME_SEQUENCES
): Promise<EntryFrameFailures> {
    const failures: EntryFrameFailures = { instrument: [], decoder: [] };
    const preFrame = preFrameRows(testCase, variant);
    for (const sequence of sequences) {
        const rows = [
            ...preFrame,
            ...sequenceRows(sequence, writtenFrame, testCase),
            ...channelOneFrameRows(writtenFrame, testCase),
        ];
        const store = installSession(testCase, rows);
        const position = placedAt(writtenFrame + testCase.delayFrames, 0, testCase.sampleRate);
        await armAt(testCase, position.seconds);
        const instrument = freshInstrument();
        const chase = chaseEvents(position.seconds);
        const frame = store.render(position.frame, position.frame + 1);
        hear(instrument, chase);
        hear(instrument, frame);
        disarmNativeLiveMidiWriter();

        const differences = variant.differences(instrument, stateWrittenThrough(testCase, writtenFrame, rows));
        if (differences.length > 0) {
            failures.instrument.push(`${sequence.join(' ')}: ${differences.join('; ')}`);
        }
        const heard = [
            ...chase,
            ...frame.filter((event): event is AudioGraphMidiChannelEvent => !isMidiNoteEvent(event)),
        ].flatMap((event) => decoderMessages(event.channel, event.message));
        const decoderOff = decoderDifferences(heard, continuousDecoderMessages(testCase, writtenFrame, rows));
        if (decoderOff.length > 0) {
            failures.decoder.push(`${sequence.join(' ')}: ${decoderOff.join('; ')}`);
        }
    }
    return failures;
}

const ENTRY_GRID_GROUPS = SAMPLE_RATES.flatMap((sampleRate) =>
    (['straight', 'looped'] as const).map((mode) => [`${sampleRate} Hz, ${mode}`, sampleRate, mode] as const)
);

describe('a hosted instrument entered at a frame holds the state continuous play leaves there (#7685)', () => {
    it.each(ENTRY_GRID_GROUPS)(
        '%s: every roll and locate entry class holds the linear-timeline state',
        async (_name, sampleRate, mode) => {
            const tally: EntryGridTally = { points: 0, failed: 0, byClass: {}, first: [] };
            for (const testCase of casesOf(ENTRY_GRID_DELAYS)) {
                if (testCase.sampleRate === sampleRate && testCase.mode === mode) {
                    for (const fraction of POSITION_FRACTIONS) {
                        await checkEntryGrid(testCase, tally, fraction);
                    }
                }
            }

            expect(tally.points).toBeGreaterThan(1000);
            expect(tally.failed, JSON.stringify({ first: tally.first, of: tally.points, byClass: tally.byClass })).toBe(
                0
            );
        },
        300_000
    );

    it.each(LANDED_PAST_ARM_POINTS)('%s', async (_name, testCase, landedFrame, fraction) => {
        const store = installSession(testCase);
        const armed = placedAt(testCase.loopStartFrame - 10, fraction, testCase.sampleRate);
        await armAt(testCase, armed.seconds);
        const landed = placedAt(landedFrame, fraction, testCase.sampleRate);
        const instrument = freshInstrument();
        hear(instrument, chaseEvents(landed.seconds, armed.seconds));
        const lastRenderedFrame = testCase.loopStartFrame + testCase.delayFrames - 1;
        hear(instrument, store.render(landed.frame, lastRenderedFrame + 1));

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
    it.each(LANDED_PAST_ARM_POINTS)('%s, then located there', async (_name, testCase, landedFrame, fraction) => {
        const store = installSession(testCase);
        await armAt(testCase, placedAt(testCase.loopStartFrame - 10, fraction, testCase.sampleRate).seconds);
        const landed = placedAt(landedFrame, fraction, testCase.sampleRate);
        const chase = chaseEvents(landed.seconds, landed.seconds);
        await armAt(testCase, landed.seconds);
        const instrument = freshInstrument();
        hear(instrument, chase);
        const lastRenderedFrame = testCase.loopStartFrame + testCase.delayFrames - 1;
        hear(instrument, store.render(landed.frame, lastRenderedFrame + 1));

        expect(stateOf(instrument)).toEqual(stateOf(stateWrittenThrough(testCase, testCase.loopStartFrame - 1)));
    });

    it.each(FAR_LOCATE_POINTS)('%s', async (_name, testCase, frame, comparesParameters, fraction, framesBack) => {
        installSession(testCase);
        const position = placedAt(frame, fraction, testCase.sampleRate);
        await armAt(testCase, position.seconds);
        const instrument = freshInstrument();
        hear(instrument, chaseEvents(position.seconds));

        const held = stateOf(instrument);
        const owed = stateOf(linearStateAt(testCase, position.frame - framesBack));
        expect(comparesParameters ? held : { ...held, parameters: [] }).toEqual(
            comparesParameters ? owed : { ...owed, parameters: [] }
        );
    });

    it('chases each message on the channel it was stored on', async () => {
        const testCase = casesOf().find(
            ({ sampleRate, delayName, mode }) =>
                sampleRate === 48_000 && delayName === '0 frames' && mode === 'straight'
        );
        if (!testCase) {
            throw new Error('the grid lost its straight 0-frame case');
        }
        const rows: StoredRow[] = [
            { id: 'ch3-cc1', beat: 0.25, controller: 1, value: 31, channel: 3 },
            { id: 'ch9-cc1', beat: 0.25, controller: 1, value: 92, channel: 9 },
            { id: 'ch3-bend', beat: 0.5, value: 1500, bend: true, channel: 3 },
            { id: 'ch9-bend', beat: 0.5, value: -700, bend: true, channel: 9 },
            { id: 'ch3-sustain', beat: 0.75, controller: SUSTAIN, value: 127, channel: 3 },
            { id: 'ch3-rpn-msb', beat: 1, controller: 101, value: 0, channel: 3 },
            { id: 'ch3-rpn-lsb', beat: 1, controller: 100, value: 0, channel: 3 },
            { id: 'ch3-data-entry', beat: 1.25, controller: 6, value: 5, channel: 3 },
            { id: 'ch9-nrpn-msb', beat: 1, controller: 99, value: 5, channel: 9 },
            { id: 'ch9-nrpn-lsb', beat: 1, controller: 98, value: 7, channel: 9 },
            { id: 'ch9-data-entry', beat: 1.25, controller: 6, value: 20, channel: 9 },
        ];
        installSession(testCase, rows);
        const positionSeconds = secondsAtBeat(2);
        await armAt(testCase, positionSeconds);

        const chase = chaseEvents(positionSeconds);
        const instrument = freshInstrument();
        hear(instrument, chase);

        const channelsChased = [...new Set(chase.map(({ channel }) => channel))].sort((left, right) => left - right);
        expect(channelsChased).toEqual([3, 9]);
        const owed = stateOf(stateWrittenThrough(testCase, frameAt(positionSeconds, testCase.sampleRate), rows));
        expect(owed.controllers).toEqual([
            ['3:1', 31],
            ['9:1', 92],
        ]);
        expect(stateOf(instrument)).toEqual(owed);
    });

    it.each(
        ENTRY_FRAME_VARIANTS.flatMap((variant) =>
            ENTRY_FRAME_SEQUENCE_POINTS.map(
                ([name, testCase, writtenFrame]) =>
                    [`${variant.name}, ${name}`, variant, testCase, writtenFrame] as const
            )
        )
    )(
        '%s: every ordered sequence of one to three select halves, data entry, step and reset messages on one channel’s entry frame, beside a second channel’s, ends both where continuous play does',
        async (_name, variant, testCase, writtenFrame) => {
            const failures = await entryFrameFailures(testCase, writtenFrame, variant);

            const firstOf = (list: readonly string[]) =>
                list
                    .slice(0, 2)
                    .map((failure) => failure.slice(0, 200))
                    .join(' | ');
            expect(ENTRY_FRAME_SEQUENCES).toHaveLength(819);
            expect(
                { instrument: failures.instrument.length, decoder: failures.decoder.length },
                `of 819 differ; instrument first: ${firstOf(failures.instrument)}; decoder first: ${firstOf(failures.decoder)}`
            ).toEqual({ instrument: 0, decoder: 0 });
        }
    );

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
