import {
    CC_DATA_DECREMENT,
    CC_DATA_ENTRY_LSB,
    CC_DATA_ENTRY_MSB,
    CC_DATA_INCREMENT,
    CC_NRPN_LSB,
    CC_NRPN_MSB,
    CC_RPN_LSB,
    CC_RPN_MSB,
    combineHighResolution,
    createMidiChannelControllerState,
    getSelectedParameterNumber,
    RPN_PITCH_BEND_SENSITIVITY,
    STANDARD_BEND_RANGE_SEMITONES,
    type MidiChannelControllerState,
    type SelectedParameterKind,
} from '../../models/MidiControllerState';
import { applyRegisteredParameterChange } from '../../services/applyRegisteredParameterChange';

type ChannelControllerMessage = Readonly<{ channel: number; controller: number; value: number }>;

type DataMessage = Readonly<{ controller: number; value: number }>;

/**
 * One parameter's history as select segments. A segment is one select of the
 * parameter and the data bytes (Data Entry, Increment, Decrement) the machine
 * took after it, up to the next select on the channel. The decoder zeroes its
 * data bytes on every select, so a restore replays each segment behind a select
 * of its own and keeps the bytes as they were sent. A parameter no Data Entry
 * MSB opened a segment of has steps that move from a value the restore cannot
 * know, so `restoreParameter` anchors the bend range and drops the steps of any
 * other parameter.
 */
type ParameterRecord = {
    kind: SelectedParameterKind;
    msb: number;
    lsb: number;
    /** The earlier segments that wrote data, oldest first, from the last one a Data Entry MSB opened. */
    kept: DataMessage[][];
    /** The data written since the parameter was last selected; empty for a select no data followed. */
    current: DataMessage[];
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

function hasData(record: ParameterRecord): boolean {
    return record.kept.length > 0 || record.current.length > 0;
}

function isDataController(controller: number): boolean {
    return (
        controller === CC_DATA_ENTRY_MSB ||
        controller === CC_DATA_ENTRY_LSB ||
        controller === CC_DATA_INCREMENT ||
        controller === CC_DATA_DECREMENT
    );
}

function isSelectController(controller: number): boolean {
    return (
        controller === CC_RPN_MSB ||
        controller === CC_RPN_LSB ||
        controller === CC_NRPN_MSB ||
        controller === CC_NRPN_LSB
    );
}

/** The select the machine just took: the parameter it names starts a new segment, and a select no data followed is not one. */
function beginSelectedParameter(fold: ChannelFold): ParameterRecord | undefined {
    const { state } = fold;
    const { selectedParameterKind: kind, selectedParameterMsb: msb, selectedParameterLsb: lsb } = state;
    if (kind === null || getSelectedParameterNumber(state) === null) {
        return undefined;
    }
    const key = parameterKey(kind, msb, lsb);
    const record = fold.parameters.get(key) ?? { kind, msb, lsb, kept: [], current: [] };
    if (record.current.length > 0) {
        record.kept.push(record.current);
        record.current = [];
    }
    fold.parameters.set(key, record);
    return record;
}

/**
 * A Data Entry MSB that opens a segment resets the parameter's coarse value, its
 * fine value and the steps taken before it, in the decoder and in a receiver
 * that keeps a value per parameter alike, so every earlier segment is dead.
 */
function recordWrite(fold: ChannelFold, record: ParameterRecord, message: DataMessage): void {
    if (record.current.length === 0 && message.controller === CC_DATA_ENTRY_MSB) {
        record.kept = [];
    }
    record.current.push(message);
    const key = parameterKey(record.kind, record.msb, record.lsb);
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

function isBendRange(record: ParameterRecord): boolean {
    return record.kind === 'rpn' && combineHighResolution(record.msb, record.lsb) === RPN_PITCH_BEND_SENSITIVITY;
}

function opensWithDataEntryMsb(segments: readonly DataMessage[][]): boolean {
    return segments[0]?.[0]?.controller === CC_DATA_ENTRY_MSB;
}

function isStep(message: DataMessage): boolean {
    return message.controller === CC_DATA_INCREMENT || message.controller === CC_DATA_DECREMENT;
}

/** Steps taken before the parameter's first Data Entry MSB step from a coarse value the restore cannot know. */
function dropStepsBeforeFirstDataEntryMsb(segments: readonly DataMessage[][]): DataMessage[][] {
    let hasCoarseValue = false;
    return segments.map((segment) =>
        segment.filter((message) => {
            hasCoarseValue ||= message.controller === CC_DATA_ENTRY_MSB;
            return hasCoarseValue || !isStep(message);
        })
    );
}

/**
 * The bend range's own anchor: the power-on range, which is what the range is
 * at the history's first select when no Data Entry ever wrote it. A segment of
 * its own, because a select zeroes the data byte an LSB after it joins.
 */
function bendRangeAnchor(channel: number, select: readonly ChannelControllerMessage[]): ChannelControllerMessage[] {
    return [
        ...select,
        { channel, controller: CC_DATA_ENTRY_MSB, value: STANDARD_BEND_RANGE_SEMITONES },
        { channel, controller: CC_DATA_ENTRY_LSB, value: 0 },
    ];
}

/**
 * One parameter's restore: each kept segment behind a full select of the
 * parameter. With no segment a Data Entry MSB opened, the steps of the kept
 * segments would step from whatever the instrument holds, so the bend range is
 * anchored at its power-on range first, and any other parameter drops the steps
 * before its first MSB and invents none. The parameter the channel ends on also
 * ends on a select no data followed, when that is how the restore's data ended,
 * so its data bytes are zero as they were.
 */
function restoreParameter(
    channel: number,
    record: ParameterRecord,
    endsOnBareSelect: boolean
): ChannelControllerMessage[] {
    const { kind, msb, lsb } = record;
    const select = selectMessages(channel, kind, msb, lsb);
    const written = record.current.length > 0 ? [...record.kept, record.current] : record.kept;
    const hasNoCoarseOpening = written.length > 0 && !opensWithDataEntryMsb(written);
    const segments = hasNoCoarseOpening && !isBendRange(record) ? dropStepsBeforeFirstDataEntryMsb(written) : written;
    const anchor = hasNoCoarseOpening && isBendRange(record) ? bendRangeAnchor(channel, select) : [];
    const body = segments
        .filter((segment) => segment.length > 0)
        .flatMap((segment) => [...select, ...segment.map((message) => ({ channel, ...message }))]);
    const endsOnData = record.current.length > 0 && (segments.at(-1)?.length ?? 0) > 0;
    return endsOnBareSelect && !endsOnData ? [...anchor, ...body, ...select] : [...anchor, ...body];
}

function chaseChannel(channel: number, messages: readonly ChannelControllerMessage[]): ChannelControllerMessage[] {
    const fold = foldChannel(messages);
    const { state, selected } = fold;
    const { selectedParameterKind: kind } = state;
    if (kind === null) {
        return [];
    }
    const written = Array.from(fold.parameters.values()).filter((record) => record !== selected && hasData(record));
    const blocks = written.flatMap((record) => restoreParameter(channel, record, false));
    if (!selected) {
        return [...blocks, ...selectMessages(channel, kind, state.selectedParameterMsb, state.selectedParameterLsb)];
    }
    return [...blocks, ...restoreParameter(channel, selected, true)];
}

/**
 * The messages that restore each channel's registered-parameter state (RPN,
 * NRPN and their Data Entry) after `messages` have played, run through the one
 * machine live input and stored playback share.
 *
 * The state is not one value per controller: a Data Entry means what the
 * parameter selected when it arrived says, and a select zeroes the data bytes
 * the machine holds. Each parameter that was written data is restored from its
 * own history, one segment at a time (`restoreParameter`), the parameter
 * written last last, and the channel ends on the selection the messages left in
 * force, the Null RPN included, so a later Data Entry addresses the same
 * parameter it would have. A Data Entry the machine ignores (no parameter
 * selected, or the Null RPN) is an ordinary controller, not state, and is not
 * restored.
 *
 * The data is replayed as sent, Data Increment and Decrement included: nothing
 * is compressed across a select, because a byte written after a select combines
 * with a zeroed one, not with what an earlier select left. A restore therefore
 * starts at the parameter's last segment a Data Entry MSB opened, which resets
 * everything before it. That assumes a receiver treats a Data Entry MSB after a
 * select as a reset of the parameter's value.
 *
 * With no such segment the steps would move from whatever the instrument holds,
 * so the restore does not depend on it. RPN 0:0 (the bend range) is sent behind
 * an anchor segment of its own at the power-on range 2.00, which is what the
 * range is at the history's first select, then every segment raw. Any other
 * parameter sends every segment raw but drops the steps before its first Data
 * Entry MSB, and never invents an MSB. The channel's final selection ends on a
 * bare select when its last segment carried no data the restore sends.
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
