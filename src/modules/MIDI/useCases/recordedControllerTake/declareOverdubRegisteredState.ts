import { createMidiChannelControllerState } from '../../models/MidiControllerState';
import { createMidiCC, type MidiCC } from '../../models/MidiNote';
import {
    type RecordedControllerBuffer,
    type RecordedRowCounts,
    recordedControllerTakeState,
} from '../../repositories/webMidi/recordedControllerTakeState';
import { applyRegisteredParameterChange } from '../../services/applyRegisteredParameterChange';
import { declareChannelState, isRegisteredParameterController } from '../../services/registeredParameterState';

import { declareRegisteredStateInBuffer } from './declareRegisteredStateInBuffer';

function replayRegisteredStateAfter(startState: readonly MidiCC[], addedCc: readonly MidiCC[]): MidiCC[] {
    const rpnCc = addedCc.filter((row) => isRegisteredParameterController(row.controller));
    const channels = new Set([...startState.map((row) => row.channel), ...rpnCc.map((row) => row.channel)]);
    const stateAfter: MidiCC[] = [];
    for (const channel of [...channels].sort((first, second) => first - second)) {
        const state = createMidiChannelControllerState();
        for (const row of startState) {
            if (row.channel === channel) {
                applyRegisteredParameterChange(state, row.controller, row.value);
            }
        }
        for (const row of rpnCc) {
            if (row.channel === channel) {
                applyRegisteredParameterChange(state, row.controller, row.value);
            }
        }
        for (const { controller, value } of declareChannelState(state)) {
            stateAfter.push(createMidiCC(controller, value, 0, channel));
        }
    }
    return stateAfter;
}

/**
 * Give the take that just ended, where it recorded into a clip an earlier take already holds rows in,
 * the registered-parameter declarations that keep each take's bends and parameter rows under the state
 * that was live when that take recorded them (`interleaveRegisteredStateDeclarations`).
 *
 * This is the take into a clip carried over from an earlier take still waiting for its commit, whose
 * earlier rows are the stored ones, that take's seed and the start of the shared buffer. The take's own
 * state in this clip starts from what the input held when the take first recorded into it
 * (`registeredStateAtFirstRow`), or from `carriedOver.declared.stateAfter` when an earlier pass already
 * declared a prefix of the take's rows. The declarations go into the take's buffered rows, so the commit
 * and its redo snapshot carry them with the same ids. An overdub into an existing clip declares when its
 * pass lands (`landOverdubPass`), against the rows the clip holds by then.
 */
function hasUndeclaredRows(buffer: RecordedControllerBuffer, takeStart: RecordedRowCounts): boolean {
    return buffer.cc.length > takeStart.cc || buffer.pitchBend.length > takeStart.pitchBend;
}

function recordDeclaredBoundary(input: {
    carriedOver: RecordedRowCounts;
    buffer: RecordedControllerBuffer;
    takeStart: RecordedRowCounts;
    rawOverdubCc: readonly MidiCC[];
    rawIds: ReadonlySet<string>;
    startState: readonly MidiCC[];
}): void {
    const { carriedOver, buffer, takeStart, rawOverdubCc, rawIds, startState } = input;
    const insertedIds = new Set(carriedOver.declared?.insertedIds ?? []);
    for (const row of buffer.cc.slice(takeStart.cc)) {
        if (!rawIds.has(row.id)) {
            insertedIds.add(row.id);
        }
    }
    carriedOver.declared = {
        cc: buffer.cc.length,
        pitchBend: buffer.pitchBend.length,
        stateAfter: replayRegisteredStateAfter(startState, rawOverdubCc),
        insertedIds,
    };
}

function resolveCarryOverInput(
    clipId: string,
    buffer: RecordedControllerBuffer,
    carriedOver: RecordedRowCounts | undefined
) {
    const takeStart = carriedOver?.declared ?? carriedOver ?? { cc: 0, pitchBend: 0 };
    const startState = carriedOver?.declared?.stateAfter ?? buffer.registeredStateAtFirstRow ?? [];
    const seedRows = carriedOver ? (recordedControllerTakeState.bendRangeSeeds.get(clipId) ?? []) : [];
    return { takeStart, startState, seedRows };
}

export function declareOverdubRegisteredState(clipId: string): void {
    const { buffers, carriedOverClips } = recordedControllerTakeState;
    const buffer = buffers.get(clipId);
    if (!buffer) {
        return;
    }
    const carriedOver = carriedOverClips.get(clipId);
    const { takeStart, startState, seedRows } = resolveCarryOverInput(clipId, buffer, carriedOver);
    if (!hasUndeclaredRows(buffer, takeStart)) {
        return;
    }
    const rawOverdubCc = buffer.cc.slice(takeStart.cc);
    const rawIds = new Set(rawOverdubCc.map((row) => row.id));
    declareRegisteredStateInBuffer({
        clipId,
        buffer,
        takeStart,
        seedRows,
        overdubStartState: startState,
    });
    if (carriedOver) {
        recordDeclaredBoundary({ carriedOver, buffer, takeStart, rawOverdubCc, rawIds, startState });
    }
}
