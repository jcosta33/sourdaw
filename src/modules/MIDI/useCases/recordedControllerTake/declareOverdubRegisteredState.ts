import { createMidiChannelControllerState } from '../../models/MidiControllerState';
import { createMidiCC, type MidiCC } from '../../models/MidiNote';
import { recordedControllerTakeState } from '../../repositories/webMidi/recordedControllerTakeState';
import { applyRegisteredParameterChange } from '../../services/applyRegisteredParameterChange';
import { declareChannelState, isRegisteredParameterController } from '../../services/registeredParameterState';

import { declareRegisteredStateInBuffer } from './declareRegisteredStateInBuffer';

function replayRegisteredStateAfter(startState: readonly MidiCC[], addedCc: readonly MidiCC[]): MidiCC[] {
    const sorted = addedCc
        .filter((row) => isRegisteredParameterController(row.controller))
        .toSorted((left, right) => left.beat - right.beat);
    const channels = new Set([...startState.map((row) => row.channel), ...sorted.map((row) => row.channel)]);
    const stateAfter: MidiCC[] = [];
    for (const channel of [...channels].sort((first, second) => first - second)) {
        const state = createMidiChannelControllerState();
        for (const row of startState) {
            if (row.channel === channel) {
                applyRegisteredParameterChange(state, row.controller, row.value);
            }
        }
        for (const row of sorted) {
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
export function declareOverdubRegisteredState(clipId: string): void {
    const { buffers, carriedOverClips, bendRangeSeeds } = recordedControllerTakeState;
    const buffer = buffers.get(clipId);
    if (!buffer) {
        return;
    }
    const carriedOver = carriedOverClips.get(clipId);
    const takeStart = carriedOver?.declared ?? carriedOver ?? { cc: 0, pitchBend: 0 };
    if (buffer.cc.length <= takeStart.cc && buffer.pitchBend.length <= takeStart.pitchBend) {
        return;
    }
    const startState = carriedOver?.declared?.stateAfter ?? buffer.registeredStateAtFirstRow ?? [];
    const rawOverdubCc = buffer.cc.slice(takeStart.cc);
    declareRegisteredStateInBuffer({
        clipId,
        buffer,
        takeStart,
        seedRows: carriedOver ? (bendRangeSeeds.get(clipId) ?? []) : [],
        overdubStartState: startState,
    });
    if (carriedOver) {
        carriedOver.declared = {
            cc: buffer.cc.length,
            pitchBend: buffer.pitchBend.length,
            stateAfter: replayRegisteredStateAfter(startState, rawOverdubCc),
        };
    }
}
