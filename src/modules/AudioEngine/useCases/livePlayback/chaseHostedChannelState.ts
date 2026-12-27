/**
 * The controller, pedal and bend state a hosted instrument holds at a position
 * (#7685).
 *
 * A play start from a position, a locate and a loop wrap land the playhead where
 * the stored messages that set the state lie behind it. The state in force is a
 * fold of the target's whole stored stream. The caller hands the position as a
 * whole frame, never as seconds, and the chase is stamped on it, so a position
 * and a message the writer would index to one frame are one frame here too, and
 * the merge that orders the chase among that frame's stored messages compares
 * the same frame.
 *
 * What is told to the instrument:
 * - a controller: its last value, only if one was written (no guessed default);
 * - a pedal (sustain above 0, sostenuto and una corda from 64): its last value
 *   only when it reads engaged. A lift is never sent, but for the one a stored
 *   reset folds to: the edge's owed lift already releases what stored playback
 *   held, and a pedal the player holds stays theirs;
 * - a pitch bend: its last value, or centre where the stream bends the channel
 *   only later, because a bend left standing from before would be wrong;
 * - channel pressure: its last value.
 *
 * Those are absolute, so they are folded through the position's own frame: a
 * far locate's re-arm can land after that frame, the engine then drops the
 * frame's stored messages as late, and a doubled absolute message changes
 * nothing.
 *
 * The registered-parameter family (RPN and NRPN selects, Data Entry, Data
 * Increment and Decrement: controllers 99, 98, 101, 100, 6, 38, 96 and 97) is
 * not absolute. A Data Entry means what the parameter selected when it arrived
 * says, and a step moves a parameter from where it stands, so a byte told twice
 * is not neutral. The chase therefore folds exactly the stored messages the
 * pass will not replay, and none the pass will: the complement of the pass's
 * admission (`registeredBoundaryFrame`, the first written frame it replays).
 * Each registered byte then reaches the instrument once, in written order. The
 * fold is the MIDI module's, injected (`registeredParameterChase`, read through
 * the AudioEngine port) and ends in a canonical restore of each parameter and
 * the selection in force before the replayed frames; a caller that runs no
 * registered chase says `'none'`.
 *
 * Channel mode messages (120 to 127: All Sound Off, Reset All Controllers, All
 * Notes Off and the rest) are events, not state: replaying one would sound off
 * or reset every controller chased ahead of it. They are never chased, and the
 * native decode of `chase-midi-channel` refuses them by name.
 *
 * A stored Reset All Controllers (121) is folded into the values RP-015 defines
 * for it, because those values are the exact state continuous play leaves, not
 * a guessed default. At a reset on a channel, at or before the position, every
 * covered key the fold already holds for that channel is replaced in place by
 * its RP-015 value: expression (11) 127, channel pressure 0, pitch bend centre,
 * and every other covered controller, the pedals included, 0. A key the stream
 * never wrote before the reset stays absent, so a reset adds no entries. CC 0
 * and 32, 7, 10, 70 to 79, 91 to 95 and the channel-mode band are exempt, and a
 * later write wins as always. The registered-parameter fold takes a null select
 * (101 and 100 at 127) at the reset's place: the reset nulls the selection and
 * keeps the parameters' data, so data written before it is still chased and the
 * channel ends on the null select unless a select follows the reset.
 *
 * A pedal the reset lifts is the one lift a chase sends, and only for a pedal
 * the fold held engaged before the reset. It goes out as a stored lift: the
 * engine tracks it like any stored lift and never lets it reach a pedal the
 * player holds.
 *
 * The first rendered frame is the written frame P - D, P the engine frame and D
 * the strip's compensation delay in whole frames. The first frame the pass
 * replays is that frame, or, under the loop lead-in rule (`admissionSpan`) for a
 * pass that entered inside a loop, the loop start, so the lead-in the delay
 * carried in from before the loop is folded, steps included. A wrap's chase is
 * the state at the written loop start, placed a delay late with every other
 * stamp. Every position here is one whole frame, taken once at the
 * seconds-to-frames point with the stored stamps' own rounding; no comparison is
 * made in seconds.
 *
 * Out of scope, each a later slice: an instrument inserted mid-play gets no
 * chase (A); the per-device chase bank of the engine truncates beyond 128
 * events (C); a far locate loses the registered messages of the first replayed
 * frame when the re-arm's gap drops them as late (D).
 *
 * Messages come out ordered by where each key was last written in the stream.
 * Centred bends, which no write precedes, go first, and the registered-parameter
 * block goes last so the selection it ends on is the last word.
 */

import {
    CC_RESET_ALL_CONTROLLERS,
    FIRST_CHANNEL_MODE_CONTROLLER,
    REGISTERED_PARAMETER_CONTROLLERS,
} from '#/utils/midiControllerNumbers';
import { PITCH_BEND_CENTER } from '#/utils/midiData';
import { HELD_PEDAL_CONTROLLERS, isPedalControllerLift } from '#/utils/pianoPedalController';

import { type AudioGraphMidiChannelEvent, type AudioGraphMidiChannelMessage } from '../../models/AudioGraphBackend';

import { chaseRegisteredParameterState, type ChaseInput } from './chaseRegisteredParameterState';
import { secondsToFrames } from './secondsToFrames';

/** `liftsForReset` marks a pedal a stored reset lifted while the fold held it engaged: the one lift a chase sends. */
type LastWrite = Readonly<{ index: number; event: AudioGraphMidiChannelEvent; liftsForReset: boolean }>;

const CC_EXPRESSION = 11;
const EXPRESSION_AFTER_RESET = 127;

/** RP-015 leaves these controllers as they were: bank select, volume, pan, sound controllers and effect depths. */
function isExemptFromReset(controller: number): boolean {
    return (
        controller === 0 ||
        controller === 32 ||
        controller === 7 ||
        controller === 10 ||
        (controller >= 70 && controller <= 79) ||
        (controller >= 91 && controller <= 95)
    );
}

function isResetAllControllers(message: AudioGraphMidiChannelMessage): boolean {
    return message.kind === 'control-change' && message.controller === CC_RESET_ALL_CONTROLLERS;
}

/** The value RP-015 gives a covered controller, or `null` for one a reset leaves alone. */
function messageAfterReset(message: AudioGraphMidiChannelMessage): AudioGraphMidiChannelMessage | null {
    if (message.kind === 'pitch-bend') {
        return { kind: 'pitch-bend', value: PITCH_BEND_CENTER };
    }
    if (message.kind === 'channel-pressure') {
        return { kind: 'channel-pressure', value: 0 };
    }
    if (isExemptFromReset(message.controller)) {
        return null;
    }
    const value = message.controller === CC_EXPRESSION ? EXPRESSION_AFTER_RESET : 0;
    return { kind: 'control-change', controller: message.controller, value };
}

/**
 * A reset at `channel` replaces, in place, every covered key the fold already
 * holds for it; a key the stream never wrote stays absent.
 */
function applyResetAllControllers(lastWrites: Map<string, LastWrite>, channel: number): void {
    for (const [key, write] of lastWrites) {
        if (write.event.channel !== channel) {
            continue;
        }
        const message = messageAfterReset(write.event.message);
        if (!message) {
            continue;
        }
        const liftsPedal =
            message.kind === 'control-change' &&
            HELD_PEDAL_CONTROLLERS.includes(message.controller) &&
            (write.liftsForReset || !isReleasedPedal(write.event.message));
        lastWrites.set(key, { index: write.index, event: { ...write.event, message }, liftsForReset: liftsPedal });
    }
}

function keyOf(event: AudioGraphMidiChannelEvent): string {
    const { message } = event;
    if (message.kind === 'control-change') {
        return `cc:${event.channel}:${message.controller}`;
    }
    return `${message.kind}:${event.channel}`;
}

function isReleasedPedal(message: AudioGraphMidiChannelMessage): boolean {
    return (
        message.kind === 'control-change' &&
        HELD_PEDAL_CONTROLLERS.includes(message.controller) &&
        isPedalControllerLift(message.controller, message.value)
    );
}

function isRegisteredParameterMessage(message: AudioGraphMidiChannelMessage): boolean {
    return message.kind === 'control-change' && REGISTERED_PARAMETER_CONTROLLERS.includes(message.controller);
}

function isChannelModeMessage(message: AudioGraphMidiChannelMessage): boolean {
    if (message.kind !== 'control-change') {
        return false;
    }
    return message.controller >= FIRST_CHANNEL_MODE_CONTROLLER;
}

function frameOf(input: ChaseInput, event: AudioGraphMidiChannelEvent): number {
    return secondsToFrames(event.time, input.sampleRate);
}

function stampedOnPosition(input: ChaseInput): number {
    return input.atFrame / input.sampleRate;
}

function lastWritesAtOrBefore(input: ChaseInput): Map<string, LastWrite> {
    const lastWrites = new Map<string, LastWrite>();
    for (const [index, event] of input.stream.entries()) {
        const isFolded = frameOf(input, event) <= input.atFrame;
        if (isResetAllControllers(event.message) && isFolded) {
            applyResetAllControllers(lastWrites, event.channel);
            continue;
        }
        const isFoldedElsewhere = isChannelModeMessage(event.message) || isRegisteredParameterMessage(event.message);
        if (isFoldedElsewhere || !isFolded) {
            continue;
        }
        lastWrites.set(keyOf(event), { index, event, liftsForReset: false });
    }
    return lastWrites;
}

/** The channels the stream bends only after the position, in first-bend order: no bend at or before it holds them off centre. */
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

/** The `(channel, controller)` pairs with a declared default that the stream writes only after the position, in first-write order. */
function defaultControllerWrites(
    input: ChaseInput,
    lastWrites: ReadonlyMap<string, LastWrite>
): AudioGraphMidiChannelEvent[] {
    const { controllerDefaults } = input;
    if (!controllerDefaults || controllerDefaults.size === 0) {
        return [];
    }
    const seen = new Set<string>();
    const defaults: AudioGraphMidiChannelEvent[] = [];
    for (const event of input.stream) {
        if (event.message.kind !== 'control-change') {
            continue;
        }
        const defaultValue = controllerDefaults.get(event.message.controller);
        if (defaultValue === undefined) {
            continue;
        }
        const key = keyOf(event);
        if (lastWrites.has(key) || seen.has(key)) {
            continue;
        }
        seen.add(key);
        defaults.push({
            time: stampedOnPosition(input),
            channel: event.channel,
            message: { kind: 'control-change', controller: event.message.controller, value: defaultValue },
        });
    }
    return defaults;
}

export function chaseHostedChannelState(input: ChaseInput): AudioGraphMidiChannelEvent[] {
    const lastWrites = lastWritesAtOrBefore(input);
    const centred = centredBendChannels(input, lastWrites).map((channel): AudioGraphMidiChannelEvent => ({
        time: stampedOnPosition(input),
        channel,
        message: { kind: 'pitch-bend', value: PITCH_BEND_CENTER },
    }));
    const defaults = defaultControllerWrites(input, lastWrites);
    const unreleased = Array.from(lastWrites.values()).filter(
        ({ event, liftsForReset }) => liftsForReset || !isReleasedPedal(event.message)
    );
    const inStreamOrder = unreleased.sort((left, right) => left.index - right.index);
    const written = inStreamOrder.map(({ event }): AudioGraphMidiChannelEvent => ({
        ...event,
        time: stampedOnPosition(input),
    }));
    return [...centred, ...defaults, ...written, ...chaseRegisteredParameterState(input)];
}
