import type { Track } from '#/modules/Arrangement/stores';
import type { NebulaDriftTracks } from './createNebulaDriftTracks';

type Send = Track['sends'][number];
type NextPan = () => number;

function send(busId: string, level: number): Send {
    return { busId, level, preFader: false };
}

function createPanRotation(): NextPan {
    const widePans = [-38, 34, -28, 30, -22, 26, -40, 36];
    let pi = 0;
    function nextPan(): number {
        return widePans[pi++ % widePans.length] ?? 0;
    }
    return nextPan;
}

function applyGains(nebula: NebulaDriftTracks): void {
    nebula.tSubDrone.gain = 0;
    nebula.tDarkMist.gain = 0;
    nebula.tGrainHaze.gain = 1;
    nebula.tEtherealVeil.gain = 1;
    nebula.tSweepHorizon.gain = 0.85;
    nebula.tWarmHalo.gain = 0.2;
    nebula.tRisingMist.gain = 1;
    nebula.tWildDrift.gain = 1;
    nebula.tGrainStutter.gain = 1;
    nebula.tMetalTick.gain = 1;
    nebula.tPluckA.gain = 1;
    nebula.tBellDust.gain = 1;
    nebula.tSeqRipple.gain = 1;
    nebula.tLeadMoog.gain = 1;
    nebula.tLeadSync.gain = 1;
    nebula.tBassGroove.gain = 1;
    nebula.tLevHigh.gain = 0.1;
    nebula.tLevMid.gain = 0.1;
    nebula.tLevLow.gain = 0.1;
    nebula.tLevCall.gain = 0.1;
    nebula.tLevAnswer.gain = 0.1;
    nebula.toasterFolder.gain = 1.25;
}

function applyPans(nebula: NebulaDriftTracks, nextPan: NextPan): void {
    nebula.tSubDrone.pan = nextPan();
    nebula.tDarkMist.pan = nextPan();
    nebula.tGrainHaze.pan = nextPan();
    nebula.tEtherealVeil.pan = nextPan();
    nextPan(); // keep widePans rotation aligned; Sweep uses automation extremes
    nebula.tSweepHorizon.pan = -50;
    nebula.tWarmHalo.pan = nextPan();
    nebula.tRisingMist.pan = nextPan();
    nebula.tWildDrift.pan = nextPan();
    nebula.tGrainStutter.pan = nextPan();
    nebula.tMetalTick.pan = nextPan();
    nebula.tPluckA.pan = nextPan();
    nebula.tBellDust.pan = nextPan();
    nebula.tSeqRipple.pan = nextPan();
    nebula.tLeadMoog.pan = -6;
    nebula.tLeadSync.pan = 8;
    nebula.tBassGroove.pan = 0;
    nebula.tLevHigh.pan = -20;
    nebula.tLevMid.pan = 6;
    nebula.tLevLow.pan = -12;
    nebula.tLevCall.pan = 18;
    nebula.tLevAnswer.pan = -16;
}

function applyToasterPadGains(nebula: NebulaDriftTracks): void {
    for (const pad of nebula.toasterPadTracks) {
        pad.gain = 1;
    }
}

function applyReturnLevels(nebula: NebulaDriftTracks): void {
    // New track levels + pans
    nebula.tGrandCrystal.gain = 0.78;
    nebula.tGrandCrystal.pan = 4;
    nebula.tCrumbsHaze.gain = 0.55;
    nebula.tCrumbsHaze.pan = -8;
    nebula.tSpaceBus.gain = 0.9;
    nebula.tSpaceBus.pan = 0;
    nebula.tDelayBus.gain = 0.7;
    nebula.tDelayBus.pan = 0;
}

function applySends(nebula: NebulaDriftTracks): void {
    // Send/return routing ─ reverb on pads + leads, tape delay on leads + pluck
    nebula.tWarmHalo.sends = [send(nebula.tSpaceBus.id, 0.32)];
    nebula.tEtherealVeil.sends = [send(nebula.tSpaceBus.id, 0.38)];
    nebula.tRisingMist.sends = [send(nebula.tSpaceBus.id, 0.3)];
    nebula.tDarkMist.sends = [send(nebula.tSpaceBus.id, 0.22)];
    nebula.tLeadMoog.sends = [send(nebula.tSpaceBus.id, 0.24), send(nebula.tDelayBus.id, 0.28)];
    nebula.tLeadSync.sends = [send(nebula.tSpaceBus.id, 0.2), send(nebula.tDelayBus.id, 0.22)];
    nebula.tLevCall.sends = [send(nebula.tSpaceBus.id, 0.26)];
    nebula.tLevAnswer.sends = [send(nebula.tSpaceBus.id, 0.24)];
    nebula.tPluckA.sends = [send(nebula.tDelayBus.id, 0.3)];
    nebula.tGrandCrystal.sends = [send(nebula.tSpaceBus.id, 0.42)];
    nebula.tCrumbsHaze.sends = [send(nebula.tSpaceBus.id, 0.36)];
}

export function mixNebulaDrift(nebula: NebulaDriftTracks): void {
    const nextPan = createPanRotation();
    applyGains(nebula);
    applyPans(nebula, nextPan);
    applyToasterPadGains(nebula);
    applyReturnLevels(nebula);
    applySends(nebula);
}
