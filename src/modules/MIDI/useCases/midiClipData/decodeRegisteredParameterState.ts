import { createMidiChannelControllerState } from '../../models/MidiControllerState';
import { applyRegisteredParameterChange } from '../../services/applyRegisteredParameterChange';

type ChannelController = Readonly<{ controller: number; value: number }>;

/**
 * Replays one channel's controllers through the decoder that live input and
 * stored playback use, and reads the registered-parameter state it leaves.
 */
export function decodeRegisteredParameterState(messages: readonly ChannelController[]) {
    const state = createMidiChannelControllerState();
    for (const { controller, value } of messages) {
        applyRegisteredParameterChange(state, controller, value);
    }
    return {
        kind: state.selectedParameterKind,
        selectedMsb: state.selectedParameterMsb,
        selectedLsb: state.selectedParameterLsb,
        dataEntryMsb: state.dataEntryMsb,
        dataEntryLsb: state.dataEntryLsb,
        bendRangeSemitones: state.bendRangeSemitones,
    };
}
