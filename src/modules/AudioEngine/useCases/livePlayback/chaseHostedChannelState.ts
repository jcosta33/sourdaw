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
 * The entry chase (play start, locate) folds every stored event written before
 * the first frame the pass renders, plus the absolute messages on that frame
 * (a controller, a pedal, a bend, channel pressure, a registered-parameter
 * select, a Data Entry). Relative steps (Data Increment and Decrement, 96 and
 * 97) on that frame stay out (`includesPositionFrameSteps` false), because the
 * pass renders them and a step applied twice is wrong; the steps the fold keeps
 * anchor on a machine state that leaves the on-frame steps out. An absolute
 * message is folded too because a far locate's re-arm can land after that
 * frame, the engine then drops the frame's stored messages as late, and the
 * chase is the only carrier left; a doubled absolute message changes nothing.
 * The one exception is the registered-parameter selection, because replaying a
 * selection is not neutral: a Data Entry or a step addresses the selection in
 * force when it plays. Per channel, a chased registered block therefore ends on
 * the selection in force before the entry frame whenever any Data Entry (6, 38)
 * or step (96, 97) on that frame comes before the frame's last selection
 * change, the selection in force before the frame being taken from the MIDI
 * fold of what lies before it, so the pass replays the frame's data and steps
 * to the parameter continuous play applied them to. A selection change is each
 * of 101, 100, 99, 98 and Reset All Controllers (which nulls the selection)
 * counted on its own, because a select is two messages and data can sit
 * between them: CC99, then data, then CC98 addresses a half-changed selection
 * that the frame's final selection is not. A channel that selected nothing
 * before the frame ends on the null of the kind opposite to its frame's first
 * select half, because a fresh channel's first select starts its other half at
 * 0 but would keep the 127 of a null of its own kind. After the re-select, the
 * parameter's data before the frame is re-sent (its Data Entry MSB, then its
 * trail), because the decoder resets its data bytes on every select. Where every data entry and step on
 * the frame follows its last selection change, or the frame holds none, the
 * channel keeps the frame's final selection. The parameter values are still
 * folded through the whole frame.
 * A loop wrap stores the chase at the loop start, ordered after that frame's
 * stored messages, and includes the steps too: its restore is absolute (a Data
 * Entry resets a value before any step behind it, an unanchored step is a Data
 * Entry of the value held), so it lands the same state whatever the frame's
 * stored messages did first.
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
 * the strip's compensation delay in whole frames. Under the loop lead-in rule
 * (`admissionSpan`) a pass that entered inside a loop, whose roll lands where
 * the written frame lies before the loop start, renders nothing from before it,
 * so the first rendered frame is the loop start and everything before it, steps
 * included, is folded; the decision is the entry and the loop start of the pass
 * that renders after the edge, never the landed frame and never the pass in
 * flight: the armed position for a roll, the target for a locate (a pass armed
 * before the loop start folds the plain state at P - D), and the loop start only
 * when that pass loops (it enters before the loop end, so a locate from a pass
 * armed past the loop end into the loop still applies the rule). That frame is
 * placed at loop start + D, after the playhead, so the pass renders it on time
 * and the chase leaves its messages, absolute ones included, to the pass. A
 * wrap's chase is the state at the written loop start, placed a delay late with
 * every other stamp. Every position here is one whole frame, taken once at the
 * seconds-to-frames point with the stored stamps' own rounding; no comparison
 * is made in seconds.
 *
 * Out of scope, each a later slice: an instrument inserted mid-play gets no
 * chase (A); the per-device chase bank of the engine truncates beyond 128
 * events (C); a far locate loses the stored messages the re-arm's gap holds
 * (D).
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
 * (`registeredParameterChase`, read through the AudioEngine port); a caller that
 * runs no entry chase says `'none'`, and none of that state is chased.
 *
 * Messages come out ordered by where each key was last written in the stream.
 * Centred bends, which no write precedes, go first, and the registered-parameter
 * block goes last so the selection it ends on is the last word.
 */

import {
    CC_DATA_DECREMENT,
    CC_DATA_ENTRY_LSB,
    CC_DATA_ENTRY_MSB,
    CC_DATA_INCREMENT,
    CC_NRPN_LSB,
    CC_NRPN_MSB,
    CC_RESET_ALL_CONTROLLERS,
    CC_RPN_LSB,
    CC_RPN_MSB,
    FIRST_CHANNEL_MODE_CONTROLLER,
    REGISTERED_PARAMETER_CONTROLLERS,
    RELATIVE_STEP_CONTROLLERS,
} from '#/utils/midiControllerNumbers';
import { PITCH_BEND_CENTER } from '#/utils/midiData';
import { HELD_PEDAL_CONTROLLERS, isPedalControllerLift } from '#/utils/pianoPedalController';

import { type AudioGraphMidiChannelEvent, type AudioGraphMidiChannelMessage } from '../../models/AudioGraphBackend';

import { type HostedChannelMessageSource } from './projectHostedChannelStream';
import { secondsToFrames } from './secondsToFrames';

type RegisteredParameterChase = HostedChannelMessageSource['registeredParameterChase'];

type RegisteredMessage = { channel: number; controller: number; value: number };

type ChaseInput = Readonly<{
    /** The target's whole stored stream, unfiltered, in posting order. */
    stream: readonly AudioGraphMidiChannelEvent[];
    /** The position's whole frame, in the same note time the stream is in; the chase is stamped on it. */
    atFrame: number;
    sampleRate: number;
    /** Whether a relative step on the position's own frame is in the fold: a wrap's chase, not an entry's. */
    includesPositionFrameSteps: boolean;
    /** The fold of RPN and NRPN state, or `'none'` where the caller chases none. */
    registeredParameterChase: RegisteredParameterChase;
}>;

/** `liftsForReset` marks a pedal a stored reset lifted while the fold held it engaged: the one lift a chase sends. */
type LastWrite = Readonly<{ index: number; event: AudioGraphMidiChannelEvent; liftsForReset: boolean }>;

const CC_EXPRESSION = 11;
const EXPRESSION_AFTER_RESET = 127;
const NULL_REGISTERED_PARAMETER_VALUE = 127;
/** The controllers that change the registered-parameter selection: a Reset All Controllers nulls it (RP-015). */
const SELECTION_CONTROLLERS: readonly number[] = [
    CC_RPN_MSB,
    CC_RPN_LSB,
    CC_NRPN_MSB,
    CC_NRPN_LSB,
    CC_RESET_ALL_CONTROLLERS,
];
const DATA_CONTROLLERS: readonly number[] = [
    CC_DATA_ENTRY_MSB,
    CC_DATA_ENTRY_LSB,
    CC_DATA_INCREMENT,
    CC_DATA_DECREMENT,
];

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
        if (isResetAllControllers(event.message) && isFolded(input, event)) {
            applyResetAllControllers(lastWrites, event.channel);
            continue;
        }
        const isFoldedElsewhere = isChannelModeMessage(event.message) || isRegisteredParameterMessage(event.message);
        if (isFoldedElsewhere || !isFolded(input, event)) {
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

function isSelectionChange(controller: number): boolean {
    return SELECTION_CONTROLLERS.includes(controller);
}

function isDataOrStep(controller: number): boolean {
    return DATA_CONTROLLERS.includes(controller);
}

function isOnEntryFrame(input: ChaseInput, event: AudioGraphMidiChannelEvent): boolean {
    return !input.includesPositionFrameSteps && secondsToFrames(event.time, input.sampleRate) === input.atFrame;
}

/**
 * The channels whose entry frame plays a Data Entry or a step before the
 * frame's last selection change, each half of a select counted on its own: the
 * fold ends such a channel on the selection the frame leaves, but the pass
 * replays that data and those steps first, to the selection in force when each
 * plays, which the frame's last change has not reached.
 */
function channelsAddressingTheSelectionBeforeTheFrame(input: ChaseInput): number[] {
    const firstDataIndex = new Map<number, number>();
    const lastSelectionIndex = new Map<number, number>();
    for (const [index, event] of input.stream.entries()) {
        const { message } = event;
        if (message.kind !== 'control-change' || !isOnEntryFrame(input, event)) {
            continue;
        }
        if (isSelectionChange(message.controller)) {
            lastSelectionIndex.set(event.channel, index);
        } else if (isDataOrStep(message.controller) && !firstDataIndex.has(event.channel)) {
            firstDataIndex.set(event.channel, index);
        }
    }
    const channels: number[] = [];
    for (const [channel, dataIndex] of firstDataIndex) {
        if (dataIndex < (lastSelectionIndex.get(channel) ?? -1)) {
            channels.push(channel);
        }
    }
    return channels;
}

function isSelectMsb(message: RegisteredMessage): boolean {
    return message.controller === CC_RPN_MSB || message.controller === CC_NRPN_MSB;
}

function nullSelection(channel: number, kind: 'rpn' | 'nrpn'): RegisteredMessage[] {
    const [msbController, lsbController] = kind === 'rpn' ? [CC_RPN_MSB, CC_RPN_LSB] : [CC_NRPN_MSB, CC_NRPN_LSB];
    return [
        { channel, controller: msbController, value: NULL_REGISTERED_PARAMETER_VALUE },
        { channel, controller: lsbController, value: NULL_REGISTERED_PARAMETER_VALUE },
    ];
}

/**
 * The null a channel that selected nothing before the frame ends on: the null
 * of the kind opposite to the first select half its entry frame sends. A fresh
 * channel's first half-select starts its other half at 0, but over a null of
 * its own kind it would keep the null's 127. Reset All Controllers nulls the
 * Null RPN whatever came before, so the Null NRPN stands.
 */
function nullSelectionOppositeTheFrame(input: ChaseInput, channel: number): RegisteredMessage[] {
    const first = input.stream.find(
        (event) =>
            event.channel === channel &&
            event.message.kind === 'control-change' &&
            isOnEntryFrame(input, event) &&
            isSelectionChange(event.message.controller)
    );
    const isNrpnHalf =
        first?.message.kind === 'control-change' &&
        (first.message.controller === CC_NRPN_MSB || first.message.controller === CC_NRPN_LSB);
    return nullSelection(channel, isNrpnHalf ? 'rpn' : 'nrpn');
}

/**
 * The data the fold wrote to the parameter a select pair names, as it follows
 * that parameter's own select: the decoder zeroes its data bytes on every
 * select, so a select that returns to the parameter must be followed by them.
 */
function dataFollowingSelect(
    own: readonly RegisteredMessage[],
    select: readonly RegisteredMessage[]
): RegisteredMessage[] {
    const [msb, lsb] = select;
    let data: RegisteredMessage[] = [];
    for (const [index, message] of own.entries()) {
        if (!isSelectMsb(message)) {
            continue;
        }
        const next = own.slice(index + 2).findIndex(isSelectMsb);
        const following = own.slice(index + 2, next === -1 ? undefined : index + 2 + next);
        const sameSelect =
            message.controller === msb?.controller &&
            message.value === msb.value &&
            own[index + 1]?.value === lsb?.value;
        if (sameSelect && following.length > 0) {
            data = following;
        }
    }
    return data;
}

/**
 * The selection the fold's output leaves a channel on, with that parameter's
 * data behind it. A channel that selected nothing takes the null opposite to
 * its frame's first select half, and has no data.
 */
function trailingSelection(
    input: ChaseInput,
    chased: readonly RegisteredMessage[],
    channel: number
): RegisteredMessage[] {
    const own = chased.filter((message) => message.channel === channel);
    const lastSelect = own.findLastIndex(isSelectMsb);
    if (lastSelect === -1) {
        return nullSelectionOppositeTheFrame(input, channel);
    }
    const select = own.slice(lastSelect, lastSelect + 2);
    return [...select, ...dataFollowingSelect(own, select)];
}

/** The selection each affected channel held before the entry frame, as the MIDI fold of what came before it leaves it. */
function selectionsBeforeTheFrame(
    input: ChaseInput,
    registeredParameterChase: Exclude<RegisteredParameterChase, 'none'>
): RegisteredMessage[] {
    const channels = channelsAddressingTheSelectionBeforeTheFrame(input);
    if (channels.length === 0) {
        return [];
    }
    const before = registeredParameterChase(
        registeredMessagesWhere(input, (event) => secondsToFrames(event.time, input.sampleRate) < input.atFrame)
    );
    return channels.flatMap((channel) => trailingSelection(input, before, channel));
}

function registeredParameterEvents(input: ChaseInput): AudioGraphMidiChannelEvent[] {
    const { registeredParameterChase } = input;
    if (registeredParameterChase === 'none') {
        return [];
    }
    const chased = [
        ...registeredParameterChase(registeredMessagesWhere(input, (event) => isFolded(input, event))),
        ...selectionsBeforeTheFrame(input, registeredParameterChase),
    ];
    return chased.map(({ channel, controller, value }): AudioGraphMidiChannelEvent => ({
        time: stampedOnPosition(input),
        channel,
        message: { kind: 'control-change', controller, value },
    }));
}

function registeredMessagesWhere(
    input: ChaseInput,
    includes: (event: AudioGraphMidiChannelEvent) => boolean
): RegisteredMessage[] {
    const messages: RegisteredMessage[] = [];
    for (const event of input.stream) {
        if (!includes(event)) {
            continue;
        }
        if (isResetAllControllers(event.message)) {
            // The reset nulls the selection and keeps the parameters' data.
            messages.push(
                { channel: event.channel, controller: CC_RPN_MSB, value: NULL_REGISTERED_PARAMETER_VALUE },
                { channel: event.channel, controller: CC_RPN_LSB, value: NULL_REGISTERED_PARAMETER_VALUE }
            );
            continue;
        }
        if (event.message.kind === 'control-change' && isRegisteredParameterMessage(event.message)) {
            messages.push({ channel: event.channel, controller: event.message.controller, value: event.message.value });
        }
    }
    return messages;
}

export function chaseHostedChannelState(input: ChaseInput): AudioGraphMidiChannelEvent[] {
    const lastWrites = lastWritesAtOrBefore(input);
    const centred = centredBendChannels(input, lastWrites).map((channel): AudioGraphMidiChannelEvent => ({
        time: stampedOnPosition(input),
        channel,
        message: { kind: 'pitch-bend', value: PITCH_BEND_CENTER },
    }));
    const unreleased = Array.from(lastWrites.values()).filter(
        ({ event, liftsForReset }) => liftsForReset || !isReleasedPedal(event.message)
    );
    const inStreamOrder = unreleased.sort((left, right) => left.index - right.index);
    const written = inStreamOrder.map(({ event }): AudioGraphMidiChannelEvent => ({
        ...event,
        time: stampedOnPosition(input),
    }));
    return [...centred, ...written, ...registeredParameterEvents(input)];
}
