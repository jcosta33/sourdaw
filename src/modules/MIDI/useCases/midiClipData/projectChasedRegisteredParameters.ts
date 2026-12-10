import {
    CC_DATA_ENTRY_LSB,
    CC_DATA_ENTRY_MSB,
    CC_NRPN_LSB,
    CC_NRPN_MSB,
    CC_RPN_LSB,
    CC_RPN_MSB,
    createMidiChannelControllerState,
    getSelectedParameterNumber,
    type MidiChannelControllerState,
    type SelectedParameterKind,
} from '../../models/MidiControllerState';
import { applyRegisteredParameterChange } from '../../services/applyRegisteredParameterChange';

type ChannelControllerMessage = Readonly<{ channel: number; controller: number; value: number }>;

type ParameterData = {
    kind: SelectedParameterKind;
    msb: number;
    lsb: number;
    dataMsb: number | undefined;
    dataLsb: number | undefined;
};

function parameterKey(kind: SelectedParameterKind, msb: number, lsb: number): string {
    return `${kind}:${msb}:${lsb}`;
}

function selectMessages(
    channel: number,
    kind: SelectedParameterKind,
    msb: number,
    lsb: number
): ChannelControllerMessage[] {
    const [msbController, lsbController] = kind === 'rpn' ? [CC_RPN_MSB, CC_RPN_LSB] : [CC_NRPN_MSB, CC_NRPN_LSB];
    return [
        { channel, controller: msbController, value: msb },
        { channel, controller: lsbController, value: lsb },
    ];
}

function dataMessages(channel: number, data: ParameterData): ChannelControllerMessage[] {
    const messages: ChannelControllerMessage[] = [];
    if (data.dataMsb !== undefined) {
        messages.push({ channel, controller: CC_DATA_ENTRY_MSB, value: data.dataMsb });
    }
    if (data.dataLsb !== undefined) {
        messages.push({ channel, controller: CC_DATA_ENTRY_LSB, value: data.dataLsb });
    }
    return messages;
}

/** What the data entry the machine just took wrote, against the parameter it was selected to. */
function recordDataEntry(
    dataByParameter: Map<string, ParameterData>,
    state: MidiChannelControllerState,
    controller: number,
    value: number
): void {
    const { selectedParameterKind: kind } = state;
    if (kind === null) {
        return;
    }
    const key = parameterKey(kind, state.selectedParameterMsb, state.selectedParameterLsb);
    const data = dataByParameter.get(key) ?? {
        kind,
        msb: state.selectedParameterMsb,
        lsb: state.selectedParameterLsb,
        dataMsb: undefined,
        dataLsb: undefined,
    };
    if (controller === CC_DATA_ENTRY_MSB) {
        data.dataMsb = value;
    } else {
        data.dataLsb = value;
    }
    // Reinserted so the parameter written last is restored last.
    dataByParameter.delete(key);
    dataByParameter.set(key, data);
}

function chaseChannel(channel: number, messages: readonly ChannelControllerMessage[]): ChannelControllerMessage[] {
    const state = createMidiChannelControllerState();
    const dataByParameter = new Map<string, ParameterData>();
    for (const { controller, value } of messages) {
        const taken = applyRegisteredParameterChange(state, controller, value);
        const isDataEntry = controller === CC_DATA_ENTRY_MSB || controller === CC_DATA_ENTRY_LSB;
        if (taken && isDataEntry && getSelectedParameterNumber(state) !== null) {
            recordDataEntry(dataByParameter, state, controller, value);
        }
    }
    const restored = [...dataByParameter.values()].flatMap((data) => [
        ...selectMessages(channel, data.kind, data.msb, data.lsb),
        ...dataMessages(channel, data),
    ]);
    const { selectedParameterKind: kind } = state;
    if (kind === null) {
        return restored;
    }
    const selection = { kind, msb: state.selectedParameterMsb, lsb: state.selectedParameterLsb };
    const lastRestored = [...dataByParameter.keys()].at(-1);
    if (lastRestored === parameterKey(selection.kind, selection.msb, selection.lsb)) {
        return restored;
    }
    return [...restored, ...selectMessages(channel, selection.kind, selection.msb, selection.lsb)];
}

/**
 * The messages that restore each channel's registered-parameter state (RPN,
 * NRPN and their Data Entry) after `messages` have played, run through the one
 * machine live input and stored playback share.
 *
 * The state is not one value per controller: a Data Entry means what the
 * parameter selected when it arrived says. Each parameter that was written
 * data is restored as its own select followed by the data written to it, the
 * parameter written last last, and the channel ends on the selection the
 * messages left in force, the Null RPN included, so a later Data Entry
 * addresses the same parameter it would have. A Data Entry the machine ignores
 * (no parameter selected, or the Null RPN) is an ordinary controller, not
 * state, and is not restored. Data Increment and Decrement are events and are
 * never passed in.
 */
export function projectChasedRegisteredParameters(
    messages: readonly ChannelControllerMessage[]
): ChannelControllerMessage[] {
    const byChannel = new Map<number, ChannelControllerMessage[]>();
    for (const message of messages) {
        const channelMessages = byChannel.get(message.channel) ?? [];
        channelMessages.push(message);
        byChannel.set(message.channel, channelMessages);
    }
    return [...byChannel].flatMap(([channel, channelMessages]) => chaseChannel(channel, channelMessages));
}
