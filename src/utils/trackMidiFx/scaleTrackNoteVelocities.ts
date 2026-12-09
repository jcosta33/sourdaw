import { clampVelocity } from '../midiData';

import {
    readTrackMidiFxParameter,
    TRACK_MIDI_FX_PARAMETERS,
    type TrackMidiFxDevice,
    type TrackMidiFxNote,
} from './trackMidiFxDevice';

/**
 * The Velocity MIDI effect: each note's velocity is multiplied by `scale`, then `offset` is added, and the
 * result is rounded and held inside 1..127 (velocity 0 would read as a note-off). This is the scale-and-add
 * shape of the velocity processors in Ableton Live's Velocity device and Logic's Velocity Processor; the
 * identity is scale 1, offset 0.
 */
export function scaleTrackNoteVelocities<TNote extends TrackMidiFxNote>(
    device: TrackMidiFxDevice,
    notes: readonly TNote[]
): TNote[] {
    const scale = readTrackMidiFxParameter(device, 'scale', TRACK_MIDI_FX_PARAMETERS.velocity.scale);
    const offset = readTrackMidiFxParameter(device, 'offset', TRACK_MIDI_FX_PARAMETERS.velocity.offset);
    return notes.map((note) => ({ ...note, velocity: clampVelocity(Math.round(note.velocity * scale + offset)) }));
}
