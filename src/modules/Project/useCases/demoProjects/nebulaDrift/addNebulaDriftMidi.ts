import { createNebulaDriftBedsNotes } from './addNebulaDriftBedsMidi';
import { createNebulaDriftLeadsNotes } from './addNebulaDriftLeadsMidi';
import { createNebulaDriftLevainNotes } from './addNebulaDriftLevainMidi';
import { createNebulaDriftMotionNotes } from './addNebulaDriftMotionMidi';
import { createNebulaDriftPianoNotes } from './addNebulaDriftPianoMidi';
import { createNebulaDriftToasterMidi } from './addNebulaDriftToasterMidi';
import { createNebulaDriftClips } from './createNebulaDriftClips';

import type { MidiNote } from '../../../models/DemoProjectTypes';
import type { NebulaDriftClips } from './createNebulaDriftClips';
import type { NebulaDriftTracks } from './createNebulaDriftTracks';

type NebulaDriftNotes = ReturnType<typeof createNebulaDriftBedsNotes> &
    ReturnType<typeof createNebulaDriftMotionNotes> &
    ReturnType<typeof createNebulaDriftLeadsNotes> &
    ReturnType<typeof createNebulaDriftLevainNotes> &
    ReturnType<typeof createNebulaDriftPianoNotes>;

function clearTrackMidiClips(nebula: NebulaDriftTracks): void {
    const midiTracks = [
        nebula.tSubDrone,
        nebula.tDarkMist,
        nebula.tGrainHaze,
        nebula.tEtherealVeil,
        nebula.tSweepHorizon,
        nebula.tWarmHalo,
        nebula.tRisingMist,
        nebula.tWildDrift,
        nebula.tGrainStutter,
        nebula.tMetalTick,
        nebula.tPluckA,
        nebula.tBellDust,
        nebula.tSeqRipple,
        nebula.tLeadMoog,
        nebula.tLeadSync,
        nebula.tBassGroove,
        nebula.tLevHigh,
        nebula.tLevMid,
        nebula.tLevLow,
        nebula.tLevCall,
        nebula.tLevAnswer,
        nebula.tGrandCrystal,
        nebula.tCrumbsHaze,
        ...nebula.toasterPadTracks,
    ];
    for (const track of midiTracks) {
        track.clips = [];
    }
}

function assignBaseClips(nebula: NebulaDriftTracks, clips: NebulaDriftClips): void {
    nebula.tSubDrone.clips = [clips.sub];
    nebula.tDarkMist.clips = [clips.dark];
    nebula.tGrainHaze.clips = [clips.grain];
    nebula.tEtherealVeil.clips = [clips.veil];
    nebula.tSweepHorizon.clips = [clips.sweep];
    nebula.tWarmHalo.clips = [clips.warm];
    nebula.tRisingMist.clips = [clips.rise];
    nebula.tWildDrift.clips = [clips.wild];
    nebula.tGrainStutter.clips = [clips.grainStutter];
    nebula.tMetalTick.clips = [clips.metalTick];
    nebula.tPluckA.clips = [clips.pluck];
    nebula.tBellDust.clips = [clips.bell];
    nebula.tSeqRipple.clips = [clips.growl];
    nebula.tLeadMoog.clips = [clips.leadMoog];
    nebula.tLeadSync.clips = [clips.leadSync];
    nebula.tBassGroove.clips = [clips.bass];
    nebula.tLevHigh.clips = [clips.levainHigh];
    nebula.tLevMid.clips = [clips.levainMid];
    nebula.tLevLow.clips = [clips.levainLow];
    nebula.tLevCall.clips = [clips.levainCall];
    nebula.tLevAnswer.clips = [clips.levainAnswer];
    nebula.tGrandCrystal.clips = [clips.grandCrystal];
    nebula.tCrumbsHaze.clips = [clips.crumbsHaze];
}

function mapBaseNotes(clips: NebulaDriftClips, notes: NebulaDriftNotes): Record<string, MidiNote[]> {
    return {
        [clips.sub.id]: notes.sub,
        [clips.dark.id]: notes.dark,
        [clips.grain.id]: notes.grain,
        [clips.veil.id]: notes.veil,
        [clips.sweep.id]: notes.sweep,
        [clips.warm.id]: notes.warm,
        [clips.rise.id]: notes.rise,
        [clips.wild.id]: notes.wild,
        [clips.grainStutter.id]: notes.grainStutter,
        [clips.metalTick.id]: notes.metalTick,
        [clips.pluck.id]: notes.pluck,
        [clips.bell.id]: notes.bell,
        [clips.growl.id]: notes.growl,
        [clips.leadMoog.id]: notes.leadMoog,
        [clips.leadSync.id]: notes.leadSync,
        [clips.bass.id]: notes.bass,
        [clips.levainHigh.id]: notes.levainHigh,
        [clips.levainMid.id]: notes.levainMid,
        [clips.levainLow.id]: notes.levainLow,
        [clips.levainCall.id]: notes.levainCall,
        [clips.levainAnswer.id]: notes.levainAnswer,
        [clips.grandCrystal.id]: notes.grandCrystal,
        [clips.crumbsHaze.id]: notes.crumbsHaze,
    };
}

export function addNebulaDriftMidi(nebula: NebulaDriftTracks): Record<string, MidiNote[]> {
    const clips = createNebulaDriftClips(nebula);
    const notes: NebulaDriftNotes = {
        ...createNebulaDriftBedsNotes(),
        ...createNebulaDriftMotionNotes(),
        ...createNebulaDriftLeadsNotes(),
        ...createNebulaDriftLevainNotes(),
        ...createNebulaDriftPianoNotes(),
    };
    const toaster = createNebulaDriftToasterMidi(nebula);
    clearTrackMidiClips(nebula);
    assignBaseClips(nebula, clips);
    for (const [index, track] of nebula.toasterPadTracks.entries()) {
        track.clips = toaster.clips[index] ?? [];
    }
    const notesByClipId = mapBaseNotes(clips, notes);
    Object.assign(notesByClipId, toaster.notesByClipId);
    return notesByClipId;
}
