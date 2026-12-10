/**
 * The stored controllers and pitch bend a hosted instrument plays (#7297).
 *
 * A clip's controller rows (mod wheel, expression, sustain and every other CC,
 * the RPN messages that set a bend range among them) and its pitch-bend rows
 * reach a hosted CLAP or VST3 instrument as the MIDI channel messages they
 * are, in the same `schedule-midi` as the notes, so the engine hands each one
 * over on the frame it was written for.
 *
 * Every placement is the one the Web Audio carriers already use: a controller
 * through `projectClipControllers` (the live scheduler's projection, which
 * plays a clip's loop passes, offset, carry and closing-line pedal lift) and a
 * bend through `projectChannelBend` (the same passes, in posting order). Both
 * are the composition root's, taken as values for the reason the note
 * projectors are. A beat becomes a time through the clock the notes are placed
 * on, so a controller written under a note lands on that note's frame.
 *
 * The engine's built-in instrument bodies voice keys alone, so no message is
 * addressed to one; channel pressure has no stored row and so no producer.
 */

import { type AudioGraphMidiChannelEvent } from '../../models/AudioGraphBackend';

import { channelMessagesInSpan } from './channelMessagesInSpan';
import { projectHostedChannelStream, type ProjectHostedChannelStreamInput } from './projectHostedChannelStream';

type ProjectHostedChannelMessagesInput = ProjectHostedChannelStreamInput &
    Readonly<{
        /** The half-open stretch of the engine clock the programme covers. */
        span: Readonly<{ startSeconds: number; endSeconds: number }>;
    }>;

/**
 * The channel messages a hosted instrument's track plays over the span, in
 * posting order: controllers, then bends, each sorted by time within its kind.
 */
export function projectHostedChannelMessages(input: ProjectHostedChannelMessagesInput): AudioGraphMidiChannelEvent[] {
    return channelMessagesInSpan(projectHostedChannelStream(input), input.span);
}
