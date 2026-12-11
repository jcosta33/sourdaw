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

/**
 * One parameter's history: its data as the fold compresses it, and the split at
 * the select that last arrived. The decoder zeroes its data bytes on every
 * select, so what a restore owes that select is the data held before it and,
 * after a select again, the writes that followed it exactly as they were sent.
 */
type ParameterRecord = {
    data: ParameterData;
    /** The data as it stood when the parameter was last selected; `undefined` when it held none. */
    before: ParameterData | undefined;
    /** The bend range the channel held at that select, which steps in `before` are measured from. */
    bendRangeAtSelect: number | undefined;
    /** Every Data Entry and step taken since that select, as sent. */
    since: DataMessage[];
    /** How many steps open `since` with no Data Entry before them, and the bend range they left. */
    leadingSteps: number;
    bendRangeAfterLeadingSteps: number | undefined;
};

type ChannelFold = {
    state: MidiChannelControllerState;
    /** Ordered by each parameter's last write, so the one written last is restored last. */
    parameters: Map<string, ParameterRecord>;
    /** The parameter now selected; `undefined` for none or the null one. */
    selected: ParameterRecord | undefined;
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

function hasData(data: ParameterData): boolean {
    return data.dataMsb !== undefined || data.trail.length > 0;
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
 * Entry before them drops the steps and keeps only the LSB. A fresh select does
 * not end the run, because the select resets the machine's data bytes but not
 * the value it stepped.
 */
function recordDataEntry(data: ParameterData, state: MidiChannelControllerState, message: DataMessage): void {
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

/** The Data Entry of the value `stepBendRange` itself stores for a bend range. */
function bendRangeEntry(data: ParameterData, bendRangeSemitones: number): ParameterData {
    const semitones = Math.trunc(bendRangeSemitones);
    return {
        ...data,
        dataMsb: semitones,
        anchored: true,
        trail: [{ controller: CC_DATA_ENTRY_LSB, value: Math.round((bendRangeSemitones - semitones) * 100) }],
    };
}

/**
 * A step with no Data Entry before it moves a value the channel never had
 * written, so replaying it raw would step again on every chase. Bend range is
 * restored as the absolute value the machine held; any other parameter has no
 * value to restore.
 */
function anchorSteps(data: ParameterData, bendRangeSemitones: number | undefined): ParameterData | null {
    if (data.anchored || data.trail.length === 0) {
        return data;
    }
    if (!isPitchBendSensitivity(data) || bendRangeSemitones === undefined) {
        return null;
    }
    return bendRangeEntry(data, bendRangeSemitones);
}

function isSelectController(controller: number): boolean {
    return (
        controller === CC_RPN_MSB ||
        controller === CC_RPN_LSB ||
        controller === CC_NRPN_MSB ||
        controller === CC_NRPN_LSB
    );
}

/** The select the machine just took: the parameter it names starts a new run of writes, with what it held so far as `before`. */
function beginSelectedParameter(fold: ChannelFold): ParameterRecord | undefined {
    const { state } = fold;
    const { selectedParameterKind: kind, selectedParameterMsb: msb, selectedParameterLsb: lsb } = state;
    if (kind === null || getSelectedParameterNumber(state) === null) {
        return undefined;
    }
    const key = parameterKey(kind, msb, lsb);
    const record = fold.parameters.get(key) ?? {
        data: { kind, msb, lsb, dataMsb: undefined, anchored: false, trail: [] },
        before: undefined,
        bendRangeAtSelect: undefined,
        since: [],
        leadingSteps: 0,
        bendRangeAfterLeadingSteps: undefined,
    };
    record.before = hasData(record.data) ? { ...record.data, trail: [...record.data.trail] } : undefined;
    record.bendRangeAtSelect = state.bendRangeSemitones;
    record.since = [];
    record.leadingSteps = 0;
    record.bendRangeAfterLeadingSteps = undefined;
    fold.parameters.set(key, record);
    return record;
}

function recordWrite(fold: ChannelFold, record: ParameterRecord, message: DataMessage): void {
    const { state } = fold;
    recordDataEntry(record.data, state, message);
    const opensTheRun = record.since.every(isStep) && !record.before?.anchored;
    record.since.push(message);
    if (opensTheRun && isStep(message)) {
        record.leadingSteps += 1;
        record.bendRangeAfterLeadingSteps = state.bendRangeSemitones;
    }
    const key = parameterKey(record.data.kind, record.data.msb, record.data.lsb);
    fold.parameters.delete(key);
    fold.parameters.set(key, record);
}

function foldChannel(messages: readonly ChannelControllerMessage[]): ChannelFold {
    const fold: ChannelFold = { state: createMidiChannelControllerState(), parameters: new Map(), selected: undefined };
    for (const message of messages) {
        const { controller, value } = message;
        if (!applyRegisteredParameterChange(fold.state, controller, value)) {
            continue;
        }
        if (isSelectController(controller)) {
            fold.selected = beginSelectedParameter(fold);
        } else if (isDataController(controller) && fold.selected) {
            recordWrite(fold, fold.selected, { controller, value });
        }
    }
    return fold;
}

/**
 * The writes a parameter took since its last select, as sent. Steps that open
 * them with no Data Entry before them moved a value the channel never had
 * written: the bend range is restored as the value they left, any other
 * parameter drops them.
 */
function sinceMessages(channel: number, record: ParameterRecord): ChannelControllerMessage[] {
    const rest = record.since.slice(record.leadingSteps).map((message) => ({ channel, ...message }));
    const { bendRangeAfterLeadingSteps } = record;
    if (record.leadingSteps === 0 || !isPitchBendSensitivity(record.data) || bendRangeAfterLeadingSteps === undefined) {
        return rest;
    }
    return [...dataMessages(channel, bendRangeEntry(record.data, bendRangeAfterLeadingSteps)), ...rest];
}

/**
 * One parameter's restore: its select, the data it held before it was last
 * selected, its select again (only when that data was sent, because the decoder
 * zeroes its data bytes on a select), then the writes since, as sent.
 */
function restoreParameter(channel: number, record: ParameterRecord): ChannelControllerMessage[] {
    const { kind, msb, lsb } = record.data;
    const select = selectMessages(channel, kind, msb, lsb);
    const earlier = record.before ? anchorSteps(record.before, record.bendRangeAtSelect) : null;
    const earlierMessages = earlier ? dataMessages(channel, earlier) : [];
    const reselect = earlierMessages.length > 0 ? [...earlierMessages, ...select] : [];
    return [...select, ...reselect, ...sinceMessages(channel, record)];
}

function chaseChannel(channel: number, messages: readonly ChannelControllerMessage[]): ChannelControllerMessage[] {
    const fold = foldChannel(messages);
    const { state, selected } = fold;
    const { selectedParameterKind: kind } = state;
    if (kind === null) {
        return [];
    }
    const written = Array.from(fold.parameters.values()).filter(
        (record) => record !== selected && hasData(record.data)
    );
    const blocks = written.flatMap((record) => restoreParameter(channel, record));
    if (!selected) {
        return [...blocks, ...selectMessages(channel, kind, state.selectedParameterMsb, state.selectedParameterLsb)];
    }
    return [...blocks, ...restoreParameter(channel, selected)];
}

/**
 * The messages that restore each channel's registered-parameter state (RPN,
 * NRPN and their Data Entry) after `messages` have played, run through the one
 * machine live input and stored playback share.
 *
 * The state is not one value per controller: a Data Entry means what the
 * parameter selected when it arrived says. Each parameter that was written
 * data is restored in the decoder's own two parts (`restoreParameter`), the
 * parameter written last last, and the channel ends on the selection the
 * messages left in force, the Null RPN included, so a later Data Entry
 * addresses the same parameter it would have. A Data Entry the machine ignores
 * (no parameter selected, or the Null RPN) is an ordinary controller, not
 * state, and is not restored.
 *
 * Data Increment and Decrement move a parameter from where it stands, so they
 * are part of that state, and a chase must restore absolute state because a
 * relative step would add again on every chase (every loop wrap). A step is
 * restored raw behind the Data Entry that set the value it moves. Steps with no
 * Data Entry before them are not: the bend range is restored as the Data Entry
 * of the value the machine holds, and any other parameter, having no value
 * written, drops them. A step the machine ignores is dropped like a Data Entry.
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
