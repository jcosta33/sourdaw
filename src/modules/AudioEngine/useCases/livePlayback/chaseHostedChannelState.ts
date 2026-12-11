/**
 * The controller, pedal and bend state a hosted instrument holds at a position
 * (#7685).
 *
 * A play start from a position, a locate and a loop wrap land the playhead where
 * the stored messages that set the state lie behind it. The state in force is a
 * fold of the target's whole stored stream over every message at or before the
 * position's frame. The caller hands the position as that whole frame, never as
 * seconds, and the chase is stamped on it, so a position and a message the
 * writer would index to one frame are one frame here too, and the merge that
 * orders the chase among that frame's stored messages compares the same frame.
 *
 * Every absolute message on the position's own frame is in the fold: a
 * controller, a pedal, a bend, channel pressure, a registered-parameter select
 * and a Data Entry. At a play start the writer's schedule plays that frame's
 * stored messages as well, but a locate outside the window the old store still
 * holds does not: the re-arm's schedule for that frame lands after the playhead
 * has passed it and the engine drops it as late. The chase is the only thing
 * that can carry the message there, and a duplicate of an absolute message is
 * idempotent.
 *
 * A relative step (Data Increment, Data Decrement: 96 and 97) on that frame is
 * the exception when the chase is an entry's (`includesPositionFrameSteps` is
 * false: a play start and a locate), because a second application of a step is
 * wrong and the frame's own store plays it. A locate beyond the old store's
 * window therefore loses an on-frame step as it loses any message in the
 * re-arm's gap. The steps the fold keeps (before the frame) anchor on a machine
 * state that leaves the on-frame steps out. A loop wrap stores the chase at the
 * loop start, ordered after that frame's stored messages, and includes the
 * steps too: its restore is absolute (a Data Entry resets a value before any
 * step behind it, an unanchored step is a Data Entry of the value held), so it
 * lands the same state whatever the frame's stored messages did first.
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
 * Channel mode messages (120 to 127: All Sound Off, Reset All Controllers, All
 * Notes Off and the rest) are events, not state: replaying one would sound off
 * or reset every controller chased ahead of it. They are never chased, and the
 * reset semantics of RP-015 are not modelled. Folding a stored Reset All
 * Controllers (it would cut the fold) is deferred to a separate #7685 slice.
 *
 * RPN and NRPN selects, Data Entry and Data Increment/Decrement (controllers
 * 99, 98, 101, 100, 6, 38, 96 and 97) are not one value per controller: a Data
 * Entry means what the parameter selected when it arrived says, and an
 * increment moves a parameter from where it stands. They are folded as
 * registered-parameter state instead: each parameter that holds data comes out
 * as its own select followed by its data and the increments and decrements
 * written after it, and the channel ends on the selection the stream left in
 * force, the null included. 96 and 97 are therefore not chased as controllers
 * but restored as part of that state. The fold is the MIDI module's, injected
 * (`projectRegisteredParameters`); without it none of that state is chased.
 *
 * Messages come out ordered by where each key was last written in the stream.
 * Centred bends, which no write precedes, go first, and the registered-parameter
 * block goes last so the selection it ends on is the last word.
 */

import {
    FIRST_CHANNEL_MODE_CONTROLLER,
    REGISTERED_PARAMETER_CONTROLLERS,
    RELATIVE_STEP_CONTROLLERS,
} from '#/utils/midiControllerNumbers';
import { PITCH_BEND_CENTER } from '#/utils/midiData';
import { HELD_PEDAL_CONTROLLERS, isPedalControllerLift } from '#/utils/pianoPedalController';

import { type AudioGraphMidiChannelEvent, type AudioGraphMidiChannelMessage } from '../../models/AudioGraphBackend';

import { type HostedChannelMessageSource } from './projectHostedChannelStream';
import { secondsToFrames } from './secondsToFrames';

type RegisteredParameterProjector = NonNullable<HostedChannelMessageSource['projectChasedRegisteredParameters']>;

type ChaseInput = Readonly<{
    /** The target's whole stored stream, unfiltered, in posting order. */
    stream: readonly AudioGraphMidiChannelEvent[];
    /** The position's whole frame, in the same note time the stream is in; the chase is stamped on it. */
    atFrame: number;
    sampleRate: number;
    /** Whether a relative step on the position's own frame is in the fold: a wrap's chase, not an entry's. */
    includesPositionFrameSteps: boolean;
    /** `null` where the composition root configured none: no RPN or NRPN state is then chased. */
    projectRegisteredParameters: RegisteredParameterProjector | null;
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
    return (
        message.kind === 'control-change' &&
        HELD_PEDAL_CONTROLLERS.includes(message.controller) &&
        isPedalControllerLift(message.controller, message.value)
    );
}

function isRegisteredParameterMessage(message: AudioGraphMidiChannelMessage): boolean {
    return message.kind === 'control-change' && REGISTERED_PARAMETER_CONTROLLERS.includes(message.controller);
}

function isControllerEvent(message: AudioGraphMidiChannelMessage): boolean {
    if (message.kind !== 'control-change') {
        return false;
    }
    return message.controller >= FIRST_CHANNEL_MODE_CONTROLLER;
}

function isRelativeStep(message: AudioGraphMidiChannelMessage): boolean {
    return message.kind === 'control-change' && RELATIVE_STEP_CONTROLLERS.includes(message.controller);
}

function isFolded(input: ChaseInput, event: AudioGraphMidiChannelEvent): boolean {
    const eventFrame = secondsToFrames(event.time, input.sampleRate);
    if (eventFrame !== input.atFrame) {
        return eventFrame < input.atFrame;
    }
    return input.includesPositionFrameSteps || !isRelativeStep(event.message);
}

function stampedOnPosition(input: ChaseInput): number {
    return input.atFrame / input.sampleRate;
}

function lastWritesAtOrBefore(input: ChaseInput): Map<string, LastWrite> {
    const lastWrites = new Map<string, LastWrite>();
    for (const [index, event] of input.stream.entries()) {
        const isFoldedElsewhere = isControllerEvent(event.message) || isRegisteredParameterMessage(event.message);
        if (isFoldedElsewhere || !isFolded(input, event)) {
            continue;
        }
        lastWrites.set(keyOf(event), { index, event });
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

function registeredParameterEvents(input: ChaseInput): AudioGraphMidiChannelEvent[] {
    const { projectRegisteredParameters } = input;
    if (!projectRegisteredParameters) {
        return [];
    }
    const messages: { channel: number; controller: number; value: number }[] = [];
    for (const event of input.stream) {
        if (event.message.kind !== 'control-change' || !isRegisteredParameterMessage(event.message)) {
            continue;
        }
        if (isFolded(input, event)) {
            messages.push({ channel: event.channel, controller: event.message.controller, value: event.message.value });
        }
    }
    return projectRegisteredParameters(messages).map(({ channel, controller, value }): AudioGraphMidiChannelEvent => ({
        time: stampedOnPosition(input),
        channel,
        message: { kind: 'control-change', controller, value },
    }));
}

export function chaseHostedChannelState(input: ChaseInput): AudioGraphMidiChannelEvent[] {
    const lastWrites = lastWritesAtOrBefore(input);
    const centred = centredBendChannels(input, lastWrites).map((channel): AudioGraphMidiChannelEvent => ({
        time: stampedOnPosition(input),
        channel,
        message: { kind: 'pitch-bend', value: PITCH_BEND_CENTER },
    }));
    const unreleased = Array.from(lastWrites.values()).filter(({ event }) => !isReleasedPedal(event.message));
    const inStreamOrder = unreleased.sort((left, right) => left.index - right.index);
    const written = inStreamOrder.map(({ event }): AudioGraphMidiChannelEvent => ({
        ...event,
        time: stampedOnPosition(input),
    }));
    return [...centred, ...written, ...registeredParameterEvents(input)];
}
