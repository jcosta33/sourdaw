import { type AudioGraphMidiNoteEvent, type AudioGraphScheduledMidiEvent } from '../../models/AudioGraphBackend';

/** A channel message carries a `message` and a note does not: the shape the wire tells them apart by. */
export function isMidiNoteEvent(event: AudioGraphScheduledMidiEvent): event is AudioGraphMidiNoteEvent {
    return !('message' in event);
}
