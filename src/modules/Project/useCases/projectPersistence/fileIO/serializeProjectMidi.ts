import { type MidiStoreState } from '#/modules/MIDI/stores';

import { type ProjectMidi, type ProjectMidiCC, type ProjectMidiPitchBend } from '../../../models/ProjectData';

import { mapProjectMidiValues } from './midiStateMapping';
import { serializeProjectMidiNote } from './serializeProjectMidiNote';

type RuntimeCC = MidiStoreState['ccByClipId'][string][number];
type RuntimePitchBend = MidiStoreState['pitchBendByClipId'][string][number];
type SerializableMidiState = Omit<MidiStoreState, 'probabilitySeed'> & { probabilitySeed?: number };

function serializeProjectMidiCC(cc: RuntimeCC): ProjectMidiCC {
    return { beat: cc.beat, controller: cc.controller, value: cc.value, channel: cc.channel };
}

function serializeProjectMidiPitchBend(pb: RuntimePitchBend): ProjectMidiPitchBend {
    const serialized: ProjectMidiPitchBend = { beat: pb.beat, value: pb.value, channel: pb.channel };
    if (pb.channelScoped === true) {
        serialized.channelScoped = true;
    }
    if (pb.noteStartOnly === true) {
        serialized.noteStartOnly = true;
    }
    return serialized;
}

/** Serialize the runtime MIDI store into the `.sourdaw` MIDI block. */
export function serializeProjectMidi(midi: SerializableMidiState): ProjectMidi {
    const serialized: ProjectMidi = {
        notesByClipId: mapProjectMidiValues({
            byClipId: midi.notesByClipId,
            mapEntry: serializeProjectMidiNote,
        }),
        ccByClipId: mapProjectMidiValues({
            byClipId: midi.ccByClipId,
            mapEntry: serializeProjectMidiCC,
        }),
        pitchBendByClipId: mapProjectMidiValues({
            byClipId: midi.pitchBendByClipId,
            mapEntry: serializeProjectMidiPitchBend,
        }),
    };

    if (
        typeof midi.probabilitySeed === 'number' &&
        Number.isInteger(midi.probabilitySeed) &&
        midi.probabilitySeed >= 0 &&
        midi.probabilitySeed <= 0xffff_ffff
    ) {
        serialized.probabilitySeed = midi.probabilitySeed;
    }

    if (midi.noteCoordinateFormat === 'clip-relative') {
        serialized.noteCoordinateFormat = midi.noteCoordinateFormat;
    }

    return serialized;
}
