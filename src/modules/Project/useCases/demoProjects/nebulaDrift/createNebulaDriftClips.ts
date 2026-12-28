import { createMidiClip } from '../demoUtils/createMidiClip';

import { S, TB } from './nebulaDriftConstants';

import type { NebulaDriftTracks } from './createNebulaDriftTracks';

export type NebulaDriftClip = ReturnType<typeof createMidiClip>;

export type NebulaDriftClips = {
    sub: NebulaDriftClip;
    dark: NebulaDriftClip;
    grain: NebulaDriftClip;
    veil: NebulaDriftClip;
    sweep: NebulaDriftClip;
    warm: NebulaDriftClip;
    rise: NebulaDriftClip;
    wild: NebulaDriftClip;
    grainStutter: NebulaDriftClip;
    metalTick: NebulaDriftClip;
    pluck: NebulaDriftClip;
    bell: NebulaDriftClip;
    growl: NebulaDriftClip;
    leadMoog: NebulaDriftClip;
    leadSync: NebulaDriftClip;
    grandCrystal: NebulaDriftClip;
    crumbsHaze: NebulaDriftClip;
    bass: NebulaDriftClip;
    levainHigh: NebulaDriftClip;
    levainMid: NebulaDriftClip;
    levainLow: NebulaDriftClip;
    levainCall: NebulaDriftClip;
    levainAnswer: NebulaDriftClip;
};

function clip(trackId: string, name: string): NebulaDriftClip {
    return createMidiClip(trackId, name, 0, TB);
}

export function createNebulaDriftClips(nebula: NebulaDriftTracks): NebulaDriftClips {
    const sub = clip(nebula.tSubDrone.id, 'Sub');
    const dark = clip(nebula.tDarkMist.id, 'Mist');
    const grain = clip(nebula.tGrainHaze.id, 'Grain');
    const veil = clip(nebula.tEtherealVeil.id, 'Veil');
    const sweep = clip(nebula.tSweepHorizon.id, 'Sweep');
    const warm = clip(nebula.tWarmHalo.id, 'Halo');
    const rise = clip(nebula.tRisingMist.id, 'Rise');
    const wild = clip(nebula.tWildDrift.id, 'Wild');
    const grainStutter = clip(nebula.tGrainStutter.id, 'Stutter');
    const metalTick = clip(nebula.tMetalTick.id, 'Metal');
    const pluck = clip(nebula.tPluckA.id, 'Pluck');
    const bell = clip(nebula.tBellDust.id, 'Bell');
    const growl = clip(nebula.tSeqRipple.id, 'Growl');
    const leadMoog = clip(nebula.tLeadMoog.id, 'Sitar');
    const leadSync = clip(nebula.tLeadSync.id, 'Sync');
    const grandCrystal = clip(nebula.tGrandCrystal.id, 'Crystal');
    const crumbsHaze = createMidiClip(nebula.tCrumbsHaze.id, 'Crumbs', S.peak, S.breakdown);
    const bass = clip(nebula.tBassGroove.id, 'Reese');
    const levainHigh = clip(nebula.tLevHigh.id, 'High');
    const levainMid = clip(nebula.tLevMid.id, 'Mid');
    const levainLow = clip(nebula.tLevLow.id, 'Low');
    const levainCall = clip(nebula.tLevCall.id, 'Call');
    const levainAnswer = clip(nebula.tLevAnswer.id, 'Answer');

    return {
        sub,
        dark,
        grain,
        veil,
        sweep,
        warm,
        rise,
        wild,
        grainStutter,
        metalTick,
        pluck,
        bell,
        growl,
        leadMoog,
        leadSync,
        grandCrystal,
        crumbsHaze,
        bass,
        levainHigh,
        levainMid,
        levainLow,
        levainCall,
        levainAnswer,
    };
}
