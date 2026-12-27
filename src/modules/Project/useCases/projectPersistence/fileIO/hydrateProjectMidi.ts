import { type MidiStoreState } from '#/modules/MIDI/stores';

import {
    type ProjectMidi,
    type ProjectMidiCC,
    type ProjectMidiNote,
    type ProjectMidiPitchBend,
} from '../../../models/ProjectData';

import { mapProjectMidiValues } from './midiStateMapping';

type RuntimeNote = MidiStoreState['notesByClipId'][string][number];
type RuntimeCC = MidiStoreState['ccByClipId'][string][number];
type RuntimePitchBend = MidiStoreState['pitchBendByClipId'][string][number];
type HydratedProjectMidi = Omit<MidiStoreState, 'probabilitySeed'> & { probabilitySeed?: number };

function hydrateProjectMidiNote(note: ProjectMidiNote): RuntimeNote {
    const hydrated: RuntimeNote = {
        ...note,
        probability: note.probability ?? 100,
    };
    if (note.expression) {
        hydrated.expression = structuredClone(note.expression);
    }
    return hydrated;
}

type HydrateProjectMidiCCInput = {
    cc: ProjectMidiCC;
    clipId: string;
    index: number;
};

type HydrateProjectMidiCCOutput = RuntimeCC;

function hydrateProjectMidiCC({ cc, clipId, index }: HydrateProjectMidiCCInput): HydrateProjectMidiCCOutput {
    return {
        id: `cc-${clipId}-${index}`,
        controller: cc.controller,
        value: cc.value,
        beat: cc.beat,
        channel: cc.channel,
    };
}

type HydrateProjectMidiPitchBendInput = {
    pb: ProjectMidiPitchBend;
    clipId: string;
    index: number;
};

type HydrateProjectMidiPitchBendOutput = RuntimePitchBend;

function hydrateProjectMidiPitchBend({
    pb,
    clipId,
    index,
}: HydrateProjectMidiPitchBendInput): HydrateProjectMidiPitchBendOutput {
    const hydrated: HydrateProjectMidiPitchBendOutput = {
        id: `pb-${clipId}-${index}`,
        value: pb.value,
        beat: pb.beat,
        channel: pb.channel,
    };
    // A bend saved before bends were scoped has no mark and keeps bending every note, as it did.
    if (pb.channelScoped === true) {
        hydrated.channelScoped = true;
    }
    if (pb.noteStartOnly === true) {
        hydrated.noteStartOnly = true;
    }
    return hydrated;
}

/** Hydrate the runtime MIDI store from the serialized `.sourdaw` MIDI block.
 *  Notes already carry ids; CC and pitch-bend get a deterministic id minted from
 *  the clip id and index, since the serialized schema omits the runtime `id`. */
export function hydrateProjectMidi(midi: ProjectMidi): HydratedProjectMidi {
    const hydrated: HydratedProjectMidi = {
        notesByClipId: mapProjectMidiValues({
            byClipId: midi.notesByClipId,
            mapEntry: hydrateProjectMidiNote,
        }),
        ccByClipId: mapProjectMidiValues({
            byClipId: midi.ccByClipId,
            mapEntry: (cc, index, clipId) => hydrateProjectMidiCC({ cc, clipId, index }),
        }),
        pitchBendByClipId: mapProjectMidiValues({
            byClipId: midi.pitchBendByClipId,
            mapEntry: (pb, index, clipId) => hydrateProjectMidiPitchBend({ pb, clipId, index }),
        }),
    };

    if (midi.probabilitySeed !== undefined) {
        hydrated.probabilitySeed = midi.probabilitySeed;
    }

    if (midi.noteCoordinateFormat !== undefined) {
        hydrated.noteCoordinateFormat = midi.noteCoordinateFormat;
    }

    return hydrated;
}
