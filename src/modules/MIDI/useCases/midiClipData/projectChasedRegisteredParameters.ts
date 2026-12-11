import {
    CC_DATA_DECREMENT,
    CC_DATA_ENTRY_LSB,
    CC_DATA_ENTRY_MSB,
    CC_DATA_INCREMENT,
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

type DataMessage = Readonly<{ controller: number; value: number }>;

type ParameterData = {
    kind: SelectedParameterKind;
    msb: number;
    lsb: number;
    dataMsb: number | undefined;
    /** Whether a Data Entry was written to this parameter, which the steps after it are measured from. */
    anchored: boolean;
    /** The Data Entry LSB and the Data Increment and Decrement written after the data MSB, in order, as sent. */
    trail: DataMessage[];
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
    const trail = data.trail.map((message) => ({ channel, ...message }));
    if (data.dataMsb === undefined) {
        return trail;
    }
    return [{ channel, controller: CC_DATA_ENTRY_MSB, value: data.dataMsb }, ...trail];
}

function isStep(message: DataMessage): boolean {
    return message.controller === CC_DATA_INCREMENT || message.controller === CC_DATA_DECREMENT;
}

/**
 * What the Data Entry, Increment or Decrement the machine just took did to the
 * parameter it was selected to.
 *
 * A Data Entry MSB supersedes the fractional half the way the machine does, so
 * it clears the pending LSB and ends the run of steps taken before it. A step
 * is kept as sent: replaying it after the parameter's data reproduces what it
 * did. A Data Entry LSB after steps differs by parameter: the machine steps the
 * bend range (RPN 0) itself, so its LSB re-sends the whole-unit half the steps
 * moved and the steps end there; it steps nothing else, so any other
 * parameter a Data Entry (MSB or LSB) had written before the steps keeps its
 * MSB, steps and LSB raw, in the order they were sent, and one with no Data
 * Entry before them drops the steps and keeps only the LSB. A
 * fresh select does not end the run, because the select resets the machine's
 * data bytes but not the value it stepped.
 */
function recordDataEntry(
    dataByParameter: Map<string, ParameterData>,
    state: MidiChannelControllerState,
    message: ChannelControllerMessage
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
        anchored: false,
        trail: [],
    };
    const { controller, value } = message;
    const hadDataEntry = data.anchored;
    if (controller === CC_DATA_ENTRY_MSB || controller === CC_DATA_ENTRY_LSB) {
        data.anchored = true;
    }
    if (controller === CC_DATA_ENTRY_MSB) {
        data.dataMsb = value;
        data.trail = [];
    } else if (controller === CC_DATA_ENTRY_LSB) {
        recordDataEntryLsb(data, state, { controller, value }, hadDataEntry);
    } else {
        data.trail.push({ controller, value });
    }
    // Reinserted so the parameter written last is restored last.
    dataByParameter.delete(key);
    dataByParameter.set(key, data);
}

/**
 * A Data Entry LSB. With steps before it, the bend range, which the machine
 * steps itself, re-sends the whole-unit half the steps moved and ends them
 * here. Any other parameter, which the machine steps nothing of, keeps what a
 * Data Entry before those steps wrote (its MSB, then the steps and LSB raw, in
 * the order sent); with no Data Entry before them it drops the steps and
 * invents no MSB, because continuous play never wrote one.
 */
function recordDataEntryLsb(
    data: ParameterData,
    state: MidiChannelControllerState,
    lsb: DataMessage,
    hadDataEntry: boolean
): void {
    const stepped = data.trail.some(isStep);
    if (!stepped) {
        data.trail = [lsb];
        return;
    }
    if (isPitchBendSensitivity(data)) {
        data.dataMsb = state.dataEntryMsb;
        data.trail = [lsb];
        return;
    }
    data.trail = hadDataEntry ? [...data.trail, lsb] : [lsb];
}

function isDataController(controller: number): boolean {
    return (
        controller === CC_DATA_ENTRY_MSB ||
        controller === CC_DATA_ENTRY_LSB ||
        controller === CC_DATA_INCREMENT ||
        controller === CC_DATA_DECREMENT
    );
}

function isPitchBendSensitivity(data: ParameterData): boolean {
    return data.kind === 'rpn' && data.msb === 0 && data.lsb === 0;
}

/**
 * A step with no Data Entry before it moves a value the channel never had
 * written, so replaying it raw would step again on every chase. Bend range is
 * restored as the absolute value the machine holds, written as the Data Entry
 * `stepBendRange` itself stores; any other parameter has no value to restore.
 */
function anchorSteps(data: ParameterData, state: MidiChannelControllerState): ParameterData | null {
    if (data.anchored || data.trail.length === 0) {
        return data;
    }
    if (!isPitchBendSensitivity(data) || state.bendRangeSemitones === undefined) {
        return null;
    }
    const semitones = Math.trunc(state.bendRangeSemitones);
    return {
        ...data,
        dataMsb: semitones,
        anchored: true,
        trail: [{ controller: CC_DATA_ENTRY_LSB, value: Math.round((state.bendRangeSemitones - semitones) * 100) }],
    };
}

function chaseChannel(channel: number, messages: readonly ChannelControllerMessage[]): ChannelControllerMessage[] {
    const state = createMidiChannelControllerState();
    const dataByParameter = new Map<string, ParameterData>();
    for (const message of messages) {
        const { controller, value } = message;
        const taken = applyRegisteredParameterChange(state, controller, value);
        if (taken && isDataController(controller) && getSelectedParameterNumber(state) !== null) {
            recordDataEntry(dataByParameter, state, message);
        }
    }
    const anchored = [...dataByParameter.values()].flatMap((data) => anchorSteps(data, state) ?? []);
    const restored = anchored.flatMap((data) => [
        ...selectMessages(channel, data.kind, data.msb, data.lsb),
        ...dataMessages(channel, data),
    ]);
    const { selectedParameterKind: kind } = state;
    if (kind === null) {
        return restored;
    }
    const selection = { kind, msb: state.selectedParameterMsb, lsb: state.selectedParameterLsb };
    const lastRestored = anchored.at(-1);
    if (
        lastRestored &&
        parameterKey(lastRestored.kind, lastRestored.msb, lastRestored.lsb) ===
            parameterKey(selection.kind, selection.msb, selection.lsb)
    ) {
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
 * state, and is not restored.
 *
 * Data Increment and Decrement move a parameter from where it stands, so they
 * are part of that state: the run written after a parameter's latest Data
 * Entry is restored raw behind that data, which replays what stored playback
 * sent and is idempotent because the Data Entry resets the value first. Steps
 * with no Data Entry before them are not restored raw, because a chase must
 * restore absolute state and a relative step would add again on every chase
 * (every loop wrap): the bend range is restored as the Data Entry of the value
 * the machine holds, and any other parameter, having no value written, drops
 * them. A step the machine ignores is dropped like a Data Entry.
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
