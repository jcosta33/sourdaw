/**
 * The controller, pedal and bend state a hosted instrument holds at a position
 * (#7685).
 *
 * A play start from a position, a locate and a loop wrap land the playhead where
 * the stored messages that set the state lie behind it. The state in force is a
 * fold of the target's whole stored stream over every message at or before the
 * position's frame. The fold is inclusive of that frame, so the result does not
 * depend on how messages sharing it are ordered, and it compares frames rather
 * than seconds, so a position and a message the writer would index to one frame
 * are one frame here too.
 *
 * What is told to the instrument:
 * - a controller: its last value, only if one was written (no guessed default);
 * - a pedal (sustain above 0, sostenuto and una corda from 64): its last value
 *   only when it reads engaged. A lift is never sent: the edge's owed lift
 *   already releases what stored playback held, and a pedal the player holds
 *   stays theirs;
 * - a pitch bend: its last value, or centre where the stream bends the channel
 *   only later, because a bend left standing from before would be wrong;
 * - channel pressure: its last value.
 *
 * Data increment/decrement (96, 97) and channel mode messages (120 to 127: All
 * Sound Off, Reset All Controllers, All Notes Off and the rest) are events, not
 * state: replaying one would step a parameter again, sound off or reset every
 * controller chased ahead of it. They are never chased, and the reset
 * semantics of RP-015 are not modelled.
 *
 * Messages come out ordered by where each key was last written in the stream,
 * so an RPN select reaches the instrument ahead of its data entry. Centred
 * bends, which no write precedes, go first.
 */

import { type AudioGraphMidiChannelEvent, type AudioGraphMidiChannelMessage } from '../../models/AudioGraphBackend';

import { frameAt } from './projectHostedChannelMessages';

const PITCH_BEND_CENTRE = 8192;
const SUSTAIN = 64;
const SOSTENUTO = 66;
const UNA_CORDA = 67;
const SWITCH_ENGAGED = 64;
const DATA_INCREMENT = 96;
const DATA_DECREMENT = 97;
const FIRST_CHANNEL_MODE = 120;

type ChaseInput = Readonly<{
    /** The target's whole stored stream, unfiltered, in posting order. */
    stream: readonly AudioGraphMidiChannelEvent[];
    /** The position, in the same note time the stream is in. */
    atSeconds: number;
    sampleRate: number;
}>;

type LastWrite = Readonly<{ index: number; event: AudioGraphMidiChannelEvent }>;

function keyOf(event: AudioGraphMidiChannelEvent): string {
    const { message } = event;
    if (message.kind === 'control-change') {
        return `cc:${event.channel}:${message.controller}`;
    }
    return `${message.kind}:${event.channel}`;
}

function isReleasedPedal(message: AudioGraphMidiChannelMessage): boolean {
    if (message.kind !== 'control-change') {
        return false;
    }
    if (message.controller === SUSTAIN) {
        return message.value <= 0;
    }
    if (message.controller === SOSTENUTO || message.controller === UNA_CORDA) {
        return message.value < SWITCH_ENGAGED;
    }
    return false;
}

function isControllerEvent(message: AudioGraphMidiChannelMessage): boolean {
    if (message.kind !== 'control-change') {
        return false;
    }
    return (
        message.controller === DATA_INCREMENT ||
        message.controller === DATA_DECREMENT ||
        message.controller >= FIRST_CHANNEL_MODE
    );
}

function lastWritesAtOrBefore(input: ChaseInput): Map<string, LastWrite> {
    const positionFrame = frameAt(input.atSeconds, input.sampleRate);
    const lastWrites = new Map<string, LastWrite>();
    input.stream.forEach((event, index) => {
        if (isControllerEvent(event.message) || frameAt(event.time, input.sampleRate) > positionFrame) {
            return;
        }
        lastWrites.set(keyOf(event), { index, event });
    });
    return lastWrites;
}

/** Channels the stream bends anywhere, mapped to whether a bend lies at or before the position. */
function centredBendChannels(input: ChaseInput, lastWrites: ReadonlyMap<string, LastWrite>): number[] {
    const channels: number[] = [];
    for (const event of input.stream) {
        const bendsLater = event.message.kind === 'pitch-bend' && !lastWrites.has(keyOf(event));
        if (bendsLater && !channels.includes(event.channel)) {
            channels.push(event.channel);
        }
    }
    return channels;
}

export function chaseHostedChannelState(input: ChaseInput): AudioGraphMidiChannelEvent[] {
    const lastWrites = lastWritesAtOrBefore(input);
    const centred = centredBendChannels(input, lastWrites).map((channel): AudioGraphMidiChannelEvent => ({
        time: input.atSeconds,
        channel,
        message: { kind: 'pitch-bend', value: PITCH_BEND_CENTRE },
    }));
    const written = [...lastWrites.values()]
        .filter(({ event }) => !isReleasedPedal(event.message))
        .sort((left, right) => left.index - right.index)
        .map(({ event }): AudioGraphMidiChannelEvent => ({ ...event, time: input.atSeconds }));
    return [...centred, ...written];
}
