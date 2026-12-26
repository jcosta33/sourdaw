import { type AudioGraphCommand, type AudioGraphMidiChannelEvent } from '../../models/AudioGraphBackend';

import { type LiveMidiWriterTarget } from './nativeLiveMidiWriterState';

/** One `chase-midi-channel` command per value of a target's restored state, in order. */
export function chaseCommandsOf(
    target: LiveMidiWriterTarget['target'],
    events: readonly AudioGraphMidiChannelEvent[]
): AudioGraphCommand[] {
    return events.map((event): AudioGraphCommand => ({
        kind: 'chase-midi-channel',
        target,
        channel: event.channel,
        message: event.message,
    }));
}
