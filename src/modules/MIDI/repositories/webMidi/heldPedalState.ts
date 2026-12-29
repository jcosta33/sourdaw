/**
 * The last position of each held pedal (`HELD_PEDAL_CONTROLLERS`) the live
 * input sent, per zero-based MIDI channel, as the wire carried it.
 *
 * A singleton with a different lifetime from the rest of the channel state: the
 * pedal under the musician's foot is a fact about the physical controller, so a
 * transport stop, pause or seek leaves it standing and the next take can begin
 * with it down. It is dropped when the input device is reset or torn down or
 * the target track changes, and per channel by Reset All Controllers, which
 * lifts them all.
 */
export const heldPedalState = new Map<number, Map<number, number>>();
