/**
 * Sequences that try to strand a pedal or a bent wheel the player holds on a
 * hosted instrument (#7685), driven through the production input use cases.
 *
 * Each case holds a sustain and an off-centre wheel, runs one disruption or an
 * adjacent pair of them, then sends the player's lift and recentre (unless the
 * input they would arrive on is gone: an unplug or an input reset), hands the
 * device back, and asserts that no instrument on a chain is left holding
 * anything. A device input no longer reaches must also be released as soon as
 * the disruption lands, without waiting for the player's next message.
 *
 * The engine is a fake that keeps the refusal contract the engine keeps. That
 * contract is read from the fixture the engine's own runner reads too
 * (`crates/daw-engine/src/midi/fixtures/live_hold_refusal_cases.txt`), so the
 * two cannot drift apart.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { nativeCarriedChainStore } from '#/modules/AudioEngine/stores';
import { PITCH_BEND_CENTER } from '#/utils/midiData';
import { isPedalControllerLift } from '#/utils/pianoPedalController';

import refusalCases from '../../../../../../crates/daw-engine/src/midi/fixtures/live_hold_refusal_cases.txt?raw';

import type { Device, Track } from '#/modules/Arrangement/stores';
import type { sendNativeLiveMidiChannel } from '#/modules/AudioEngine/useCases';

type LiveChannelSend = Parameters<typeof sendNativeLiveMidiChannel>[0];
type LiveMessage = LiveChannelSend['message'];

const send_native_live_midi_channel = vi.hoisted(() =>
    vi.fn<(input: LiveChannelSend) => Promise<boolean>>(async () => true)
);
const carried_devices = vi.hoisted(() => new Set<string>());
const handle_note_on = vi.hoisted(() => vi.fn<() => Promise<void> | void>());
const engine_double = vi.hoisted(() => ({
    context: { currentTime: 2, sampleRate: 48000, baseLatency: 0, outputLatency: 0 },
    getTrackStrip: () => undefined,
    setTrackGain: () => undefined,
    setTrackPan: () => undefined,
}));

vi.mock('../recordingMidiAdmissionPort', () => ({
    recordingMidiAdmissionPort: {
        isRecordingMidiInputExcluded: () => false,
        admitRecordingMidiNoteOn: () => null,
        admitRecordingMidiNoteOff: () => undefined,
        admitRecordingMidiExpression: () => undefined,
        findOpenRecordingMidiAdmission: () => undefined,
        findOpenRecordingMidiMemberAdmission: () => undefined,
        takeOwnsRecordingRoot: () => true,
    },
}));

// A note-on that waits, as one does on a Yeast round-trip, holds back the
// expression queued behind it on its channel.
vi.mock('../handleWebMidiNoteOn', () => ({
    handleWebMidiNoteOn: handle_note_on,
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        sendNativeLiveMidiChannel: send_native_live_midi_channel,
        isDeviceCarriedByNativeSession: (_trackId: string, deviceId: string) => carried_devices.has(deviceId),
        takesCarriedNativeNotes: () => false,
        sendNativeLiveMidiNote: async () => true,
        sendNativeLiveMidiControl: async () => true,
        applyNoteExpression: vi.fn(),
        builtinSynthVoice: { read: () => ({ getSynthParamsFromDevices: () => ({ detune: 0 }) }) },
        audioEngine: engine_double,
        readAudioEngine: () => engine_double,
    };
});

const { handleWebMidiMessage } = await import('../handleWebMidiMessage');
const { midiLearnRouting } = await import('../midiLearnRouting');
const { releaseForwardedLiveHolds } = await import('../releaseForwardedLiveHolds');
const { subscribeToHostedSinkMoves } = await import('../subscribeToHostedSinkMoves');
const { disposeWebMidiSubscriptions } = await import('../disposeWebMidiSubscriptions');
const { setMidiInputTrack } = await import('../setMidiInputTrack');
const { resetMidiState } = await import('../resetMidiState');
const { resolveHostedLiveSink } = await import('../resolveHostedLiveSink');
const { forwardedLiveHoldState } = await import('../../../repositories/webMidi/forwardedLiveHoldState');
const { resetInputDeviceControllerState } =
    await import('../../../repositories/webMidi/resetInputDeviceControllerState');
const { detachActiveInput } = await import('../../../repositories/webMidi/lifecycle/detachActiveInput');
const { setActiveInput } = await import('../../../repositories/webMidi/setActiveInput');
const { setTargetTrackId } = await import('../../../repositories/webMidi/setTargetTrackId');
const { getTargetTrackId } = await import('../../../repositories/webMidi/getTargetTrackId');

const PEDALS = [64, 66, 67] as const;
const CC_RESET_ALL_CONTROLLERS = 121;
const FIRST_CHANNEL_MODE_CONTROLLER = 120;
const BENT = 12_000;

/** One live channel message, as the engine is handed it or the instrument receives it. */
type ChannelMessage = Readonly<{ channel: number; message: LiveMessage }>;

/**
 * One hosted device as the engine holds it, and the instrument behind it.
 *
 * The engine side keeps the refusal contract (`StoredPedals` in
 * `crates/daw-engine`): a message the device refuses at the door (bypassed,
 * placed nowhere, or behind a buffer of keys alone) is not queued; a refused
 * lift or Reset All Controllers owes a lift for each pedal the instrument has
 * down, a refused bend owes the channel's latest refused position, and a
 * refused Reset All Controllers owes a centred one. A queue a bypassed or
 * placed-nowhere device discards owes the same for the lifts and the latest bend
 * it swallowed (`queuedLifts`, `queuedBends`). A flood of keys sheds every
 * queued message that is not held (a pedal lift or a channel mode message), and
 * a queued bend shed with no bend on its channel arriving in that block is owed;
 * a Reset All Controllers the instrument receives centres the wheel, so it counts
 * as the channel's bend. Owed lifts, then owed bends, are queued ahead of
 * anything else whenever the device takes messages again, and stay owed until
 * the instrument receives them.
 */
type FakeDevice = {
    bypassed: boolean;
    placedNowhere: boolean;
    bufferFull: boolean;
    queue: ChannelMessage[];
    queuedLifts: Set<string>;
    queuedBends: Map<number, number>;
    owedLifts: Set<string>;
    owedBends: Map<number, number>;
    payingLifts: Set<string>;
    payingBends: Set<number>;
    pedalsDown: Set<string>;
    wheels: Map<number, number>;
    delivered: ChannelMessage[];
};

function pedalKey(channel: number, pedal: number): string {
    return `${channel}:${pedal}`;
}

function isHeldPedal(controller: number): boolean {
    return PEDALS.some((pedal) => pedal === controller);
}

function createFakeDevice(): FakeDevice {
    return {
        bypassed: false,
        placedNowhere: false,
        bufferFull: false,
        queue: [],
        queuedLifts: new Set(),
        queuedBends: new Map(),
        owedLifts: new Set(),
        owedBends: new Map(),
        payingLifts: new Set(),
        payingBends: new Set(),
        pedalsDown: new Set(),
        wheels: new Map(),
        delivered: [],
    };
}

function refusesMessages(device: FakeDevice): boolean {
    return device.bypassed || device.placedNowhere || device.bufferFull;
}

/** Whether the last pedal message still queued for this pedal presses it. */
function queuedPress(device: FakeDevice, channel: number, pedal: number): boolean {
    const queued = device.queue.filter(
        (entry) =>
            entry.channel === channel && entry.message.kind === 'control-change' && entry.message.controller === pedal
    );
    const last = queued.at(-1)?.message;
    return last?.kind === 'control-change' && !isPedalControllerLift(pedal, last.value);
}

function oweLift(device: FakeDevice, channel: number, pedal: number): void {
    if (device.pedalsDown.has(pedalKey(channel, pedal)) || queuedPress(device, channel, pedal)) {
        device.owedLifts.add(pedalKey(channel, pedal));
    }
}

/** Owe a bend, which is later than any still queued on its channel. */
function oweBend(device: FakeDevice, channel: number, value: number): void {
    device.owedBends.set(channel, value);
    device.queuedBends.delete(channel);
}

function refuse(device: FakeDevice, { channel, message }: ChannelMessage): void {
    if (message.kind === 'pitch-bend') {
        oweBend(device, channel, message.value);
        return;
    }
    if (message.kind !== 'control-change') {
        return;
    }
    if (message.controller === CC_RESET_ALL_CONTROLLERS) {
        for (const pedal of PEDALS) {
            oweLift(device, channel, pedal);
        }
        oweBend(device, channel, PITCH_BEND_CENTER);
        return;
    }
    if (isHeldPedal(message.controller) && isPedalControllerLift(message.controller, message.value)) {
        oweLift(device, channel, message.controller);
    }
}

/** Note what one live message the device queued would lift or bend, should a discard swallow it. */
function noteQueued(device: FakeDevice, { channel, message }: ChannelMessage): void {
    if (message.kind === 'pitch-bend') {
        device.queuedBends.set(channel, message.value);
        return;
    }
    if (message.kind !== 'control-change') {
        return;
    }
    if (message.controller === CC_RESET_ALL_CONTROLLERS) {
        for (const pedal of PEDALS) {
            device.queuedLifts.add(pedalKey(channel, pedal));
        }
        device.queuedBends.set(channel, PITCH_BEND_CENTER);
        return;
    }
    if (isHeldPedal(message.controller) && isPedalControllerLift(message.controller, message.value)) {
        device.queuedLifts.add(pedalKey(channel, message.controller));
    }
}

/** Whether a full buffer keeps this message: a pedal lift or a channel mode message (`channel_message_shedding`). */
function isHeldEvent({ message }: ChannelMessage): boolean {
    if (message.kind !== 'control-change') {
        return false;
    }
    if (message.controller >= FIRST_CHANNEL_MODE_CONTROLLER) {
        return true;
    }
    return isHeldPedal(message.controller) && isPedalControllerLift(message.controller, message.value);
}

/** Whether the message sets the channel's wheel: a bend, or a Reset All Controllers, which centres it. */
function setsWheel(message: LiveMessage): boolean {
    return (
        message.kind === 'pitch-bend' ||
        (message.kind === 'control-change' && message.controller === CC_RESET_ALL_CONTROLLERS)
    );
}

/** Owe each queued bend a full buffer shed, when nothing setting its channel's wheel arrived in the block. */
function oweShedBends(device: FakeDevice, received: readonly ChannelMessage[]): void {
    const bentChannels = new Set(received.filter(({ message }) => setsWheel(message)).map(({ channel }) => channel));
    for (const [channel, value] of device.queuedBends) {
        if (!bentChannels.has(channel)) {
            device.owedBends.set(channel, value);
        }
    }
}

/** Owe the lifts and the latest bends a discarded queue swallowed, as a refusal owes them. */
function oweSwallowed(device: FakeDevice): void {
    for (const key of device.queuedLifts) {
        if (device.pedalsDown.has(key)) {
            device.owedLifts.add(key);
        }
    }
    for (const [channel, value] of device.queuedBends) {
        device.owedBends.set(channel, value);
    }
}

/** Queue the owed lifts, then the owed bends, that no queue carries yet. */
function payOwed(device: FakeDevice): void {
    if (refusesMessages(device)) {
        return;
    }
    for (const pedal of PEDALS) {
        for (let channel = 0; channel < 16; channel += 1) {
            const key = pedalKey(channel, pedal);
            if (!device.owedLifts.has(key) || device.payingLifts.has(key)) {
                continue;
            }
            device.payingLifts.add(key);
            device.queue.push({ channel, message: { kind: 'control-change', controller: pedal, value: 0 } });
        }
    }
    for (const [channel, value] of [...device.owedBends].sort(([left], [right]) => left - right)) {
        if (device.payingBends.has(channel)) {
            continue;
        }
        device.payingBends.add(channel);
        device.queue.push({ channel, message: { kind: 'pitch-bend', value } });
    }
}

/** The instrument receives one message, and a payment it carried is settled. */
function deliver(device: FakeDevice, received: ChannelMessage): void {
    const { channel, message } = received;
    device.delivered.push(received);
    if (message.kind === 'pitch-bend') {
        device.wheels.set(channel, message.value);
        if (device.payingBends.has(channel)) {
            device.owedBends.delete(channel);
        }
        return;
    }
    if (message.kind !== 'control-change') {
        return;
    }
    if (message.controller === CC_RESET_ALL_CONTROLLERS) {
        device.wheels.set(channel, PITCH_BEND_CENTER);
        if (device.payingBends.has(channel)) {
            device.owedBends.delete(channel);
        }
    }
    if (isHeldPedal(message.controller) && !isPedalControllerLift(message.controller, message.value)) {
        device.pedalsDown.add(pedalKey(channel, message.controller));
    }
    const lifted = PEDALS.filter(
        (pedal) =>
            message.controller === CC_RESET_ALL_CONTROLLERS ||
            (pedal === message.controller && isPedalControllerLift(pedal, message.value))
    );
    for (const pedal of lifted) {
        const key = pedalKey(channel, pedal);
        device.pedalsDown.delete(key);
        if (device.payingLifts.has(key)) {
            device.owedLifts.delete(key);
        }
    }
}

type FakeEngine = ReturnType<typeof createFakeEngine>;

function createFakeEngine() {
    const devices = new Map<string, FakeDevice>();
    function device(deviceId: string): FakeDevice {
        const existing = devices.get(deviceId);
        if (existing) {
            return existing;
        }
        const created = createFakeDevice();
        devices.set(deviceId, created);
        return created;
    }
    return {
        device,
        devices: () => [...devices.entries()],
        /** The live arm: pay what is owed, then queue the message, or refuse it at the door. */
        receive({ deviceId, channel, message }: LiveChannelSend): void {
            const target = device(deviceId);
            if (refusesMessages(target)) {
                refuse(target, { channel, message });
                return;
            }
            payOwed(target);
            target.queue.push({ channel, message });
            noteQueued(target, { channel, message });
        },
        /** One audio callback: a device handed no block discards its queue unread, owing what it swallowed. */
        block(): void {
            for (const target of devices.values()) {
                if (target.bypassed || target.placedNowhere) {
                    oweSwallowed(target);
                    target.queue = [];
                } else {
                    target.bufferFull = false;
                    payOwed(target);
                    for (const received of target.queue) {
                        deliver(target, received);
                    }
                    oweShedBends(target, target.queue);
                    target.queue = [];
                }
                target.queuedLifts.clear();
                target.queuedBends.clear();
                target.payingLifts.clear();
                target.payingBends.clear();
            }
        },
        setBypassed(deviceId: string, bypassed: boolean): void {
            device(deviceId).bypassed = bypassed;
            payOwed(device(deviceId));
        },
        setPlacedNowhere(deviceId: string, placedNowhere: boolean): void {
            device(deviceId).placedNowhere = placedNowhere;
            payOwed(device(deviceId));
        },
        /** A flood of keys: it sheds every queued message that is not held, and refuses the rest until the next block. */
        fillBuffer(deviceId: string): void {
            const target = device(deviceId);
            target.queue = target.queue.filter(isHeldEvent);
            target.bufferFull = true;
        },
    };
}

let engine: FakeEngine = createFakeEngine();

/** What the instrument still holds, by name. */
function held(deviceId: string, target: FakeDevice): string[] {
    const pedals = Array.from(target.pedalsDown, (key) => `${deviceId} pedal ${key} down`);
    const wheels = Array.from(target.wheels)
        .filter(([, value]) => value !== PITCH_BEND_CENTER)
        .map(([channel, value]) => `${deviceId} channel ${channel} wheel at ${value}`);
    return [...pedals, ...wheels];
}

// ---------------------------------------------------------------------------
// The refusal contract, row by row from the shared fixture.
// ---------------------------------------------------------------------------

/** The rows the fixture holds at least, so a row lost in an edit fails the run instead of shrinking it. */
const MIN_REFUSAL_CASES = 40;
/** The live channel messages a row sends, each on channel 0 or on the channel an `@<channel>` suffix names. */
const CHANNEL_MESSAGES = {
    press64: { kind: 'control-change', controller: 64, value: 127 },
    lift64: { kind: 'control-change', controller: 64, value: 0 },
    press66: { kind: 'control-change', controller: 66, value: 127 },
    lift66: { kind: 'control-change', controller: 66, value: 0 },
    press67: { kind: 'control-change', controller: 67, value: 127 },
    lift67: { kind: 'control-change', controller: 67, value: 0 },
    'bend+': { kind: 'pitch-bend', value: BENT },
    bendC: { kind: 'pitch-bend', value: PITCH_BEND_CENTER },
    cc121: { kind: 'control-change', controller: CC_RESET_ALL_CONTROLLERS, value: 0 },
    cc123: { kind: 'control-change', controller: 123, value: 0 },
} as const satisfies Record<string, LiveMessage>;
type ChannelMessageName = keyof typeof CHANNEL_MESSAGES;
const CHANNEL_MESSAGE_NAMES = Object.keys(CHANNEL_MESSAGES);
const DEVICE_EVENTS = ['bypass', 'unbypass', 'remove', 'reinsert', 'buffer-full', 'block'] as const;
type DeviceEvent = (typeof DEVICE_EVENTS)[number];
type RefusalEvent = DeviceEvent | Readonly<{ name: ChannelMessageName; channel: number }>;
const END_STATE_KEYS = ['held', 'wheel', 'delivered', 'owed', 'owed-bend'] as const;

type RefusalCase = Readonly<{ id: string; events: readonly RefusalEvent[]; expected: string }>;

/** A fixture name and the channel its `@<channel>` suffix names (1 to 15, without a leading zero), or channel 0 without one. */
function splitChannel(token: string): Readonly<{ name: string; channel: number }> | null {
    const [name = '', channelText, ...rest] = token.split('@');
    if (channelText === undefined) {
        return { name, channel: 0 };
    }
    const channel = Number(channelText);
    const spelled = rest.length === 0 && Number.isInteger(channel) && String(channel) === channelText;
    return spelled && channel >= 1 && channel <= 15 ? { name, channel } : null;
}

function namesOneOf(token: string, names: readonly string[]): boolean {
    const split = splitChannel(token);
    return split !== null && names.includes(split.name);
}

/** `none`, or a `,`-separated list of `names`, each with an optional channel. */
function listsOnly(value: string, names: readonly string[]): boolean {
    return value === 'none' || value.split(',').every((token) => namesOneOf(token, names));
}

const END_STATE_VALUES: Readonly<Record<string, (value: string) => boolean>> = {
    held: (value) => listsOnly(value, ['64', '66', '67']),
    wheel: (value) => value === 'centre' || value.split(',').every((token) => namesOneOf(token, ['off'])),
    delivered: (value) => listsOnly(value, CHANNEL_MESSAGE_NAMES),
    owed: (value) => value === 'yes' || value === 'no',
    'owed-bend': (value) => value === 'yes' || value === 'no',
};

function isChannelMessageName(name: string): name is ChannelMessageName {
    return CHANNEL_MESSAGE_NAMES.includes(name);
}

function parseRefusalEvent(token: string, line: string): RefusalEvent {
    const deviceEvent = DEVICE_EVENTS.find((event) => event === token);
    if (deviceEvent !== undefined) {
        return deviceEvent;
    }
    const split = splitChannel(token);
    if (split === null || !isChannelMessageName(split.name)) {
        throw new Error(`unknown event \`${token}\` in \`${line}\``);
    }
    return { name: split.name, channel: split.channel };
}

function caseLines(): string[] {
    return refusalCases
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '' && !line.startsWith('#'));
}

/** One fixture row, refusing any token outside the fixture's vocabulary and any end-state key named twice. */
function parseRefusalCase(line: string): RefusalCase {
    const fields = line.split('|').map((field) => field.trim());
    const [id, events, expected] = fields;
    if (fields.length !== 3 || id === undefined || events === undefined || expected === undefined) {
        throw new Error(`a case line has three \`|\`-separated fields: \`${line}\``);
    }
    const parsedEvents = events.split(/\s+/).map((token) => parseRefusalEvent(token, line));
    const endState = new Map<string, string>();
    for (const token of expected.split(/\s+/)) {
        const [key = '', value = ''] = token.split('=');
        const accepts = END_STATE_VALUES[key];
        if (accepts === undefined || !accepts(value)) {
            throw new Error(`unknown end-state token \`${token}\` in \`${line}\``);
        }
        if (endState.has(key)) {
            throw new Error(`duplicate end-state key \`${key}\` in \`${line}\``);
        }
        endState.set(key, value);
    }
    const expectedTokens = END_STATE_KEYS.map((key) => {
        const value = endState.get(key);
        if (value === undefined) {
            throw new Error(`no \`${key}\` in \`${line}\``);
        }
        return `${key}=${value}`;
    });
    return { id, events: parsedEvents, expected: expectedTokens.join(' ') };
}

/** A fixture name on `channel`: bare on channel 0, `name@<channel>` otherwise. */
function onChannel(name: string, channel: number): string {
    return channel === 0 ? name : `${name}@${channel}`;
}

function listOrNone(names: readonly string[], none: string): string {
    return names.length === 0 ? none : names.join(',');
}

function messageName(message: LiveMessage): string {
    if (message.kind === 'pitch-bend') {
        if (message.value === BENT) {
            return 'bend+';
        }
        if (message.value === PITCH_BEND_CENTER) {
            return 'bendC';
        }
    }
    if (message.kind === 'control-change') {
        if (isHeldPedal(message.controller)) {
            return `${message.value === 0 ? 'lift' : 'press'}${message.controller}`;
        }
        if (message.controller === CC_RESET_ALL_CONTROLLERS || message.controller === 123) {
            return `cc${message.controller}`;
        }
    }
    throw new Error(`the fixture names no delivery ${JSON.stringify(message)}`);
}

function deliveredName({ channel, message }: ChannelMessage): string {
    return onChannel(messageName(message), channel);
}

const MIDI_CHANNEL_NUMBERS = Array.from({ length: 16 }, (_, channel) => channel);

/** The pedals the instrument still has down, channel by channel, in the fixture's words. */
function heldNames(device: FakeDevice): string {
    const names = MIDI_CHANNEL_NUMBERS.flatMap((channel) =>
        PEDALS.filter((pedal) => device.pedalsDown.has(pedalKey(channel, pedal))).map((pedal) =>
            onChannel(String(pedal), channel)
        )
    );
    return listOrNone(names, 'none');
}

/** The channels whose wheel is off centre, in the fixture's words. */
function wheelNames(device: FakeDevice): string {
    const names = MIDI_CHANNEL_NUMBERS.filter(
        (channel) => (device.wheels.get(channel) ?? PITCH_BEND_CENTER) !== PITCH_BEND_CENTER
    ).map((channel) => onChannel('off', channel));
    return listOrNone(names, 'centre');
}

function yesOrNo(answer: boolean): string {
    return answer ? 'yes' : 'no';
}

const DEVICE_EVENT_ACTIONS: Record<DeviceEvent, () => void> = {
    bypass: () => engine.setBypassed('plugin-1', true),
    unbypass: () => engine.setBypassed('plugin-1', false),
    remove: () => engine.setPlacedNowhere('plugin-1', true),
    reinsert: () => engine.setPlacedNowhere('plugin-1', false),
    'buffer-full': () => engine.fillBuffer('plugin-1'),
    block: () => engine.block(),
};

function runRefusalEvent(event: RefusalEvent): void {
    if (typeof event === 'string') {
        DEVICE_EVENT_ACTIONS[event]();
        return;
    }
    engine.receive({
        trackId: 'track-1',
        deviceId: 'plugin-1',
        channel: event.channel,
        message: CHANNEL_MESSAGES[event.name],
    });
}

/** The end state one case leaves, in the fixture's own words. */
function runRefusalCase(refusalCase: RefusalCase): string {
    engine = createFakeEngine();
    for (const event of [...refusalCase.events, 'block' as const]) {
        runRefusalEvent(event);
    }
    const device = engine.device('plugin-1');
    return [
        `held=${heldNames(device)}`,
        `wheel=${wheelNames(device)}`,
        `delivered=${listOrNone(device.delivered.map(deliveredName), 'none')}`,
        `owed=${yesOrNo(device.owedLifts.size > 0)}`,
        `owed-bend=${yesOrNo(device.owedBends.size > 0)}`,
    ].join(' ');
}

describe('the fake engine keeps the refusal contract the engine keeps (#7685)', () => {
    it('does what every row of the shared fixture says', () => {
        const lines = caseLines();
        const cases = lines.map(parseRefusalCase);

        const mismatches: string[] = [];
        for (const refusalCase of cases) {
            const observed = runRefusalCase(refusalCase);
            if (observed !== refusalCase.expected) {
                mismatches.push(`${refusalCase.id}: expected \`${refusalCase.expected}\`, observed \`${observed}\``);
            }
        }

        expect(cases.length, 'every row of the fixture ran').toBe(lines.length);
        expect(cases.length, 'the fixture holds at least the rows it held').toBeGreaterThanOrEqual(MIN_REFUSAL_CASES);
        expect(mismatches).toEqual([]);
    });

    it('refuses an event or an end-state token outside the fixture’s vocabulary', () => {
        expect(() => parseRefusalCase('x | press64 stomp | held=none')).toThrow('unknown event `stomp`');
        expect(() => parseRefusalCase('x | press64@0 | held=none')).toThrow('unknown event `press64@0`');
        expect(() => parseRefusalCase('x | press64@16 | held=none')).toThrow('unknown event `press64@16`');
        expect(() =>
            parseRefusalCase('x | press64 | held=none wheel=centre delivered=none owed=no owed-bend=no pedal=up')
        ).toThrow('unknown end-state token `pedal=up`');
        expect(() => parseRefusalCase('x | press64 | held=none wheel=centre delivered=none owed=no')).toThrow(
            'no `owed-bend`'
        );
    });

    it('refuses an end-state key named twice', () => {
        expect(() =>
            parseRefusalCase('x | press64 | held=none held=64 wheel=centre delivered=none owed=no owed-bend=no')
        ).toThrow('duplicate end-state key `held`');
    });
});

// ---------------------------------------------------------------------------
// Disruption sequences through the production input use cases.
// ---------------------------------------------------------------------------

function hostedDevice(id: string): Device {
    return { id, name: id, type: 'external-plugin', bypassed: false, parameterValues: {}, externalInstanceId: id };
}

/** Field-identical replica of Arrangement's TrackDummy fixture: specs keep their own copy of a foreign `__tests__` helper. */
function instrumentTrack(devices: Device[]): Track {
    return {
        id: 'track-1',
        name: 'Track 1',
        kind: 'midi',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#ff0000',
        clips: [],
        devices,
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
    };
}

function setTrackDevices(deviceIds: readonly string[]): void {
    trackStore.set({
        tracks: [instrumentTrack(deviceIds.map(hostedDevice))],
        selectedTrackId: 'track-1',
        ghostClips: [],
    });
}

/** Record the chains the native session carries, which lands after the track store changes. */
function carry(deviceId: string): void {
    carried_devices.add(deviceId);
    nativeCarriedChainStore.update((state) => ({ revision: (state?.revision ?? 0) + 1 }));
}

class FakeMidiInput extends EventTarget implements MIDIInput {
    readonly id = 'input-1';
    readonly manufacturer = null;
    readonly name = null;
    readonly type = 'input';
    readonly version = null;
    readonly state = 'connected';
    readonly connection = 'open';
    onmidimessage: MIDIInput['onmidimessage'] = null;
    onstatechange: MIDIInput['onstatechange'] = null;
    open(): Promise<MIDIInput> {
        return Promise.resolve(this);
    }
    close(): Promise<MIDIInput> {
        return Promise.resolve(this);
    }
}

type MidiLearnFixture = {
    isLearning: boolean;
    learningTarget: string | null;
    mappings: { channel: number; cc: number }[];
};

const midiLearn: MidiLearnFixture = { isLearning: false, learningTarget: null, mappings: [] };

midiLearnRouting.configure({
    getMidiLearnState: () => midiLearn,
    // MIDI Learn takes the controller it captured as the armed control's mapping.
    completeMidiLearn: (channel, cc) => {
        midiLearn.isLearning = false;
        midiLearn.learningTarget = null;
        midiLearn.mappings.push({ channel, cc });
    },
    applyMidiMappings: () => {},
});

/** The keyboard sends one message, and the input finishes the work it queued. */
async function play(bytes: readonly number[]): Promise<void> {
    await handleWebMidiMessage({ data: new Uint8Array(bytes), timeStamp: undefined });
}

const PRESS_SUSTAIN = [0xb0, 64, 127];
const LIFT_SUSTAIN = [0xb0, 64, 0];
const BEND_UP = [0xe0, BENT & 0x7f, BENT >> 7];
const BEND_CENTRE = [0xe0, PITCH_BEND_CENTER & 0x7f, PITCH_BEND_CENTER >> 7];

type Disruption = Readonly<{
    /** Applied after the player's sustain and bend reached the instrument. */
    apply: () => Promise<void> | void;
    /** Hands the device back, after the player's lift and recentre. */
    settle: () => void;
    /** The input the player's lift and recentre would arrive on is gone, so they are never sent. */
    endsInput?: true;
}>;

function nothingToSettle(): void {}

/**
 * Stop and locate reach the input as the same use case (`stopPlayback` and
 * `executePlayheadSeek` both call `resetMidiState`); both stay in the table so
 * each pairs with its own neighbour.
 */
const DISRUPTIONS: ReadonlyArray<readonly [string, Disruption]> = [
    [
        'target switch',
        {
            apply: () => {
                setMidiInputTrack('track-2');
                engine.block();
            },
            settle: nothingToSettle,
        },
    ],
    [
        'instrument inserted ahead, carried late',
        {
            apply: () => {
                setTrackDevices(['plugin-0', 'plugin-1']);
                carry('plugin-0');
                engine.block();
            },
            settle: nothingToSettle,
        },
    ],
    [
        'sink swapped for another instrument',
        {
            apply: () => {
                setTrackDevices(['plugin-2']);
                engine.setPlacedNowhere('plugin-1', true);
                carry('plugin-2');
                engine.block();
            },
            settle: nothingToSettle,
        },
    ],
    [
        'sink taken off the chain and put back',
        {
            apply: () => {
                engine.setPlacedNowhere('plugin-1', true);
                setTrackDevices([]);
            },
            settle: () => {
                setTrackDevices(['plugin-1']);
                engine.setPlacedNowhere('plugin-1', false);
            },
        },
    ],
    [
        'MIDI Learn captures the sustain',
        {
            apply: () => {
                midiLearn.isLearning = true;
                midiLearn.learningTarget = 'mixer.volume';
            },
            settle: () => {
                midiLearn.isLearning = false;
                midiLearn.learningTarget = null;
                midiLearn.mappings = [];
            },
        },
    ],
    [
        'a mapping owns the sustain',
        {
            apply: () => {
                midiLearn.mappings = [{ channel: 0, cc: 64 }];
            },
            settle: () => {
                midiLearn.mappings = [];
            },
        },
    ],
    [
        'Reset All Controllers',
        {
            apply: async () => {
                await play([0xb0, CC_RESET_ALL_CONTROLLERS, 0]);
                engine.block();
            },
            settle: nothingToSettle,
        },
    ],
    [
        'All Notes Off',
        {
            apply: async () => {
                await play([0xb0, 123, 0]);
                engine.block();
            },
            settle: nothingToSettle,
        },
    ],
    [
        'input unplugged',
        {
            apply: () => {
                setActiveInput(new FakeMidiInput());
                // The answer every input use case hands the lifecycle.
                detachActiveInput(releaseForwardedLiveHolds);
                engine.block();
            },
            settle: nothingToSettle,
            endsInput: true,
        },
    ],
    [
        'input reset',
        {
            apply: () => {
                resetInputDeviceControllerState(releaseForwardedLiveHolds);
                engine.block();
            },
            settle: nothingToSettle,
            endsInput: true,
        },
    ],
    [
        'stop, pause or locate while playing',
        {
            // `resetMidiState` is all that a stop, a pause or a seek while
            // playing (`executePlayheadSeek`) does to the input.
            apply: () => {
                resetMidiState();
                engine.block();
            },
            settle: nothingToSettle,
        },
    ],
    [
        'device bypassed',
        {
            apply: () => engine.setBypassed('plugin-1', true),
            settle: () => engine.setBypassed('plugin-1', false),
        },
    ],
    [
        'block buffer full of keys',
        {
            apply: () => engine.fillBuffer('plugin-1'),
            settle: () => engine.block(),
        },
    ],
];

function disruptionSequences(): (readonly [string, Disruption])[][] {
    const alone = DISRUPTIONS.map((disruption) => [disruption]);
    const pairs = DISRUPTIONS.slice(1).map((disruption, index) =>
        [DISRUPTIONS[index], disruption].flatMap((entry) => (entry ? [entry] : []))
    );
    return [...alone, ...pairs];
}

/** The device the target track's live input reaches now, if any. */
function reachedDeviceId(): string | null {
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === getTargetTrackId());
    const sink = resolveHostedLiveSink(track, {
        isDeviceCarriedByNativeSession: (_trackId, deviceId) => carried_devices.has(deviceId),
        takesCarriedNativeNotes: () => false,
    });
    return sink?.id ?? null;
}

/** What instruments on a chain that live input no longer reaches, and that are handed blocks, still hold. */
function heldWhereInputNoLongerReaches(): string[] {
    const reached = reachedDeviceId();
    return engine
        .devices()
        .filter(([deviceId, target]) => deviceId !== reached && !refusesMessages(target))
        .flatMap(([deviceId, target]) => held(deviceId, target));
}

/** What every instrument still on a chain holds. */
function heldOnAChain(): string[] {
    return engine
        .devices()
        .filter(([, target]) => !target.placedNowhere)
        .flatMap(([deviceId, target]) => held(deviceId, target));
}

async function holdSustainAndBend(): Promise<void> {
    await play(PRESS_SUSTAIN);
    await play(BEND_UP);
    engine.block();
}

describe('no disruption strands the pedal or the wheel the player holds on a hosted instrument (#7685)', () => {
    beforeEach(() => {
        disposeWebMidiSubscriptions();
        resetInputDeviceControllerState(() => {});
        forwardedLiveHoldState.clear();
        handle_note_on.mockReset();
        send_native_live_midi_channel.mockImplementation(async (input) => {
            engine.receive(input);
            return true;
        });
        engine = createFakeEngine();
        carried_devices.clear();
        carried_devices.add('plugin-1');
        midiLearn.isLearning = false;
        midiLearn.learningTarget = null;
        midiLearn.mappings = [];
        setActiveInput(null);
        setTargetTrackId('track-1');
        setTrackDevices(['plugin-1']);
        subscribeToHostedSinkMoves();
    });

    afterEach(() => {
        disposeWebMidiSubscriptions();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    it.each(disruptionSequences().map((sequence) => [sequence.map(([name]) => name).join(', then '), sequence]))(
        '%s',
        async (_name, sequence) => {
            await holdSustainAndBend();
            expect(heldOnAChain(), 'the player holds the sustain and the bend').toEqual([
                'plugin-1 pedal 0:64 down',
                'plugin-1 channel 0 wheel at 12000',
            ]);

            for (const [, disruption] of sequence) {
                await disruption.apply();
            }
            expect(heldWhereInputNoLongerReaches(), 'released without waiting for the player').toEqual([]);

            if (!sequence.some(([, disruption]) => disruption.endsInput)) {
                await play(LIFT_SUSTAIN);
                await play(BEND_CENTRE);
            }
            for (const [, disruption] of [...sequence].reverse()) {
                disruption.settle();
            }
            engine.block();
            engine.block();

            expect(heldOnAChain()).toEqual([]);
        }
    );

    it('runs each disruption alone and with the next in the table', () => {
        expect(disruptionSequences()).toHaveLength(DISRUPTIONS.length * 2 - 1);
    });

    it('a stop, pause or locate sends the instrument nothing while the foot is down and the wheel bent, and the player’s own lift and recentre still arrive', async () => {
        await holdSustainAndBend();
        send_native_live_midi_channel.mockClear();

        resetMidiState();
        engine.block();

        expect(send_native_live_midi_channel, 'no lift and no recentre the player did not send').not.toHaveBeenCalled();
        expect(heldOnAChain()).toEqual(['plugin-1 pedal 0:64 down', 'plugin-1 channel 0 wheel at 12000']);

        await play(LIFT_SUSTAIN);
        await play(BEND_CENTRE);
        engine.block();

        expect(send_native_live_midi_channel.mock.calls.map(([sent]) => sent)).toEqual([
            {
                trackId: 'track-1',
                deviceId: 'plugin-1',
                channel: 0,
                message: { kind: 'control-change', controller: 64, value: 0 },
            },
            {
                trackId: 'track-1',
                deviceId: 'plugin-1',
                channel: 0,
                message: { kind: 'pitch-bend', value: PITCH_BEND_CENTER },
            },
        ]);
        expect(heldOnAChain()).toEqual([]);
    });

    it('a stop or a locate with a note-on pending does not swallow the lift and recentre queued behind it', async () => {
        await holdSustainAndBend();

        await swallowBehindPendingNoteOn(NOTE_ON_CHANNEL_0, [LIFT_SUSTAIN, BEND_CENTRE]);

        expect(heldOnAChain()).toEqual([]);
    });

    it('a stop or a locate does not swallow a Reset All Controllers queued behind a pending note-on', async () => {
        await holdSustainAndBend();

        await swallowBehindPendingNoteOn(NOTE_ON_CHANNEL_0, [[0xb0, CC_RESET_ALL_CONTROLLERS, 0]]);

        expect(heldOnAChain()).toEqual([]);
    });

    it('a swallowed lift on another channel leaves the hold on this one', async () => {
        await holdSustainAndBend();

        await swallowBehindPendingNoteOn([0x91, 60, 100], [[0xb1, 64, 0]]);

        expect(heldOnAChain()).toEqual(['plugin-1 pedal 0:64 down', 'plugin-1 channel 0 wheel at 12000']);
    });

    it('a swallowed lift of another pedal leaves the sustain held', async () => {
        await holdSustainAndBend();

        await swallowBehindPendingNoteOn(NOTE_ON_CHANNEL_0, [[0xb0, 66, 0]]);

        expect(heldOnAChain()).toEqual(['plugin-1 pedal 0:64 down', 'plugin-1 channel 0 wheel at 12000']);
    });

    it('a swallowed bend that is still off centre leaves the wheel where the instrument has it', async () => {
        await holdSustainAndBend();

        await swallowBehindPendingNoteOn(NOTE_ON_CHANNEL_0, [[0xe0, 0x00, 0x20]]);

        expect(heldOnAChain()).toEqual(['plugin-1 pedal 0:64 down', 'plugin-1 channel 0 wheel at 12000']);
    });

    it('a swallowed centred bend recentres the wheel and leaves the sustain down', async () => {
        await holdSustainAndBend();

        await swallowBehindPendingNoteOn(NOTE_ON_CHANNEL_0, [BEND_CENTRE]);

        expect(heldOnAChain()).toEqual(['plugin-1 pedal 0:64 down']);
    });
});

const NOTE_ON_CHANNEL_0 = [0x90, 60, 100];

/**
 * The keyboard sends `messages` behind a note-on still pending on its channel,
 * and a stop or a locate resets the input before the note-on settles, so the
 * queued messages never reach the instrument.
 */
async function swallowBehindPendingNoteOn(
    noteOn: readonly number[],
    messages: readonly (readonly number[])[]
): Promise<void> {
    let finishNoteOn: () => void = () => {};
    handle_note_on.mockReturnValueOnce(
        new Promise<void>((resolve) => {
            finishNoteOn = resolve;
        })
    );
    const sent = [play(noteOn), ...messages.map((bytes) => play(bytes))];
    resetMidiState();
    finishNoteOn();
    await Promise.all(sent);
    engine.block();
}
