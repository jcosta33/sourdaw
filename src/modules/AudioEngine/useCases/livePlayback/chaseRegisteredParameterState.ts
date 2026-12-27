import {
    CC_RESET_ALL_CONTROLLERS,
    CC_RPN_LSB,
    CC_RPN_MSB,
    REGISTERED_PARAMETER_CONTROLLERS,
} from '#/utils/midiControllerNumbers';

import { type AudioGraphMidiChannelEvent } from '../../models/AudioGraphBackend';

import { type HostedChannelMessageSource } from './projectHostedChannelStream';
import { secondsToFrames } from './secondsToFrames';

type RegisteredParameterChase = HostedChannelMessageSource['registeredParameterChase'];

type RegisteredMessage = { channel: number; controller: number; value: number };

export type ChaseInput = Readonly<{
    /** The target's whole stored stream, unfiltered, in posting order. */
    stream: readonly AudioGraphMidiChannelEvent[];
    /** The position's whole frame, in the same note time the stream is in; the chase is stamped on it. */
    atFrame: number;
    sampleRate: number;
    /** The first written frame the pass replays: registered messages written before it are folded, none at or after it. */
    registeredBoundaryFrame: number;
    /** The fold of RPN and NRPN state, or `'none'` where the caller chases none. */
    registeredParameterChase: RegisteredParameterChase;
    /** Default values to restore for controllers the stream writes only after `atFrame`. */
    controllerDefaults?: ReadonlyMap<number, number>;
}>;

const NULL_REGISTERED_PARAMETER_VALUE = 127;

/** The stored registered-family messages written before the first frame the pass replays, a reset taken as the Null RPN. */
function registeredMessagesBeforeBoundary(input: ChaseInput): RegisteredMessage[] {
    const messages: RegisteredMessage[] = [];
    for (const { time, channel, message } of input.stream) {
        if (
            message.kind !== 'control-change' ||
            secondsToFrames(time, input.sampleRate) >= input.registeredBoundaryFrame
        ) {
            continue;
        }
        if (message.controller === CC_RESET_ALL_CONTROLLERS) {
            // The reset nulls the selection and keeps the parameters' data.
            messages.push(
                { channel, controller: CC_RPN_MSB, value: NULL_REGISTERED_PARAMETER_VALUE },
                { channel, controller: CC_RPN_LSB, value: NULL_REGISTERED_PARAMETER_VALUE }
            );
            continue;
        }
        if (REGISTERED_PARAMETER_CONTROLLERS.includes(message.controller)) {
            messages.push({ channel, controller: message.controller, value: message.value });
        }
    }
    return messages;
}

/**
 * The restore of every registered parameter written before the pass's first
 * replayed frame, and of the selection in force there. It leaves the frames the
 * pass replays untouched, so each registered byte reaches the instrument once.
 */
export function chaseRegisteredParameterState(input: ChaseInput): AudioGraphMidiChannelEvent[] {
    const { registeredParameterChase } = input;
    if (registeredParameterChase === 'none') {
        return [];
    }
    return registeredParameterChase(registeredMessagesBeforeBoundary(input)).map(
        ({ channel, controller, value }): AudioGraphMidiChannelEvent => ({
            time: input.atFrame / input.sampleRate,
            channel,
            message: { kind: 'control-change', controller, value },
        })
    );
}
