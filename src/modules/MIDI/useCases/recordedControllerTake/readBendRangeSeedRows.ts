import { type MidiCC } from '../../models/MidiNote';

import { readLiveRegisteredStateRows } from './readLiveRegisteredStateRows';

/**
 * The registered-parameter state each channel of the live input is in, as the
 * declaration that leads a take at clip beat 0, channel by channel.
 *
 * A stored bend is the wire delta alone and its depth is read from the clip's own
 * RPN rows, so a range the keyboard declared before the take began would play at
 * the default. So would a Data Entry the take records while the keyboard left RPN 0
 * selected: heard at the range it sets, replayed with no selection. The declaration
 * is therefore the channel's whole state (`declareChannelState`), not only the
 * range: the range, and the selection the keyboard left, the Null RPN included. A
 * channel whose state is a fresh channel's has none, and this follows the pitch-bend
 * recording rule (`readHeldWheelRows` / `handleWebMidiPitchBend`): MIDI learn waiting
 * state is ignored, and MPE member channels are excluded by `readLiveRegisteredStateRows`.
 */
export function readBendRangeSeedRows(): MidiCC[] {
    return readLiveRegisteredStateRows();
}
