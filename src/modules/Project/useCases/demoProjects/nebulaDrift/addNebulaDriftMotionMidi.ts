import {
    A3,
    A4,
    A5,
    B3,
    B4,
    Bb3,
    C4,
    C5,
    D3,
    D4,
    D5,
    E3,
    E4,
    E5,
    F3,
    F4,
    Fs4,
    Fs5,
    G2,
    G4,
    G5,
    S,
    TB,
} from './nebulaDriftConstants';
import { humanize } from './nebulaDriftHumanize';
import { pick } from './nebulaDriftPick';

import type { MidiNote } from '../../../models/DemoProjectTypes';

function createSweepHorizonNotes(): MidiNote[] {
    // Sweep Horizon — slow filter sweeps on sustained notes, modal ambiguity
    const notes: MidiNote[] = [];
    const sweepPitches = [A4, D5, E5, A4, C5, G4, B4, E5, Fs5, D5];
    for (let b = 1, state = 0; b < TB; b += 10, state++) {
        const param = pick(sweepPitches, state % sweepPitches.length);
        const vel = 55 + ((state * 7) % 13) + (b >= S.peak && b < S.breakdown ? 15 : 0);
        notes.push(humanize([param, b, 7, Math.min(95, vel), state]));
        if (state % 3 === 0) {
            notes.push(
                humanize([pick(sweepPitches, (state + 3) % sweepPitches.length), b + 4.5, 4, vel - 6, state + 3])
            );
        }
    }
    return notes;
}

function createWarmHaloNotes(): MidiNote[] {
    // Warm Halo — rich chord voicings: Am7, Cmaj9, Em7, Dm9, Fmaj7 with slow voice movement
    const notes: MidiNote[] = [];
    const warmChords: readonly (readonly number[])[] = [
        [A3, C4, E4, G4], // Am7
        [C4, E4, G4, B4, D5], // Cmaj9
        [E3, G4, B4, D5], // Em7 (wide voicing)
        [D3, F4, A4, C5, E5], // Dm9
        [F3, A3, C4, E4], // Fmaj7
        [G2, B3, D4, F4, A4], // G7 (dominant passing)
        [A3, C4, E4, G4, B4], // Am9
        [Bb3, D4, F4, A4], // Bbmaj7 (Mixolydian color)
    ];
    let wi = 0;
    for (let b = 14; b < TB; b += 38, wi++) {
        const chord = pick(warmChords, wi % warmChords.length);
        const baseVel = b >= S.peak && b < S.breakdown ? 82 : 62;
        for (let ci = 0; ci < chord.length; ci++) {
            // Stagger chord tones slightly for a more organic onset
            const offset = ci * 0.15;
            const vel = Math.max(40, baseVel - ci * 3 + ((wi * 7 + ci) % 5));
            notes.push(humanize([pick(chord, ci), b + offset, 32, vel, wi * 10 + ci]));
        }
    }
    return notes;
}

function createRisingMistNotes(): MidiNote[] {
    // Rising Mist — slowly ascending gestures, sus chords resolving
    const notes: MidiNote[] = [];
    const risePairs: readonly (readonly [number, number])[] = [
        [G4, B4],
        [A4, D5],
        [E4, A4],
        [D4, G4],
        [C4, E4],
        [F4, A4],
    ];
    for (let b = 20, state = 0; b < TB; b += 16, state++) {
        const rp = pick(risePairs, state % risePairs.length);
        const vel = 50 + ((state * 5) % 11) + (b >= S.peak ? 14 : 0);
        notes.push(humanize([rp[0], b, 13, vel, state]));
        if (state % 2 === 0 || b >= S.build1) {
            notes.push(humanize([rp[1], b + 6, 8, vel - 6, state + 7]));
        }
    }
    return notes;
}

function wildNoteDuration(state: number): number {
    if (state % 5 === 0) {
        return 6.0;
    }
    if (state % 5 === 3) {
        return 1.2;
    }
    return 3.6;
}

function createWildDriftNotes(): MidiNote[] {
    // Wild Drift — chaotic, unpredictable texture. Wide intervals, chromatic neighbors.
    const notes: MidiNote[] = [];
    const wildPitches = [D4, F4, A4, C5, E5, Fs4, Bb3, D5, G4, A3, E5, B4, Fs5];
    for (let b = 0, state = 0; b < TB; b += 7.5, state++) {
        // Sparse during breakdown
        if (b >= S.breakdown && b < S.final && state % 3 !== 0) {
            continue;
        }
        // Wider velocity range for chaos
        const vel = 42 + ((state * 17) % 20) + (b >= S.peak && b < S.breakdown ? 18 : 0);
        notes.push(
            humanize([
                pick(wildPitches, state % wildPitches.length),
                b,
                wildNoteDuration(state),
                Math.min(98, vel),
                state,
            ])
        );
    }
    return notes;
}

function createGrainStutterNotes(): MidiNote[] {
    const notes: MidiNote[] = [];
    for (let b = 18, state = 0; b < TB; b += 4.25, state++) {
        if (b < S.build1 && state % 2 === 0) {
            continue;
        }
        if (b >= S.breakdown && b < S.final && state % 3 !== 0) {
            continue;
        }
        notes.push(humanize([C5, b, 0.42, 40 + (state % 5) * 3, state]));
    }
    return notes;
}

function createMetalTickNotes(): MidiNote[] {
    const notes: MidiNote[] = [];
    for (let b = 26, state = 0; b < TB; b += 13, state++) {
        notes.push(humanize([E5, b, 0.18, 46, state]));
    }
    return notes;
}

function pluckBaseVelocity(b: number): number {
    if (b >= S.peak && b < S.breakdown) {
        return 85;
    }
    if (b >= S.build1) {
        return 70;
    }
    return 55;
}

function createPluckPatternANotes(): MidiNote[] {
    const notes: MidiNote[] = [];
    const pluckA = [A4, E5, C5, G5, D5, A5, E5, B4]; // ascending 8-note pattern
    let px = 0;
    // Pattern A: every 3.5 beats
    for (let b = 10; b < TB - 4; b += 3.5) {
        if (b >= S.breakdown && b < S.final && px % 4 !== 0) {
            px++;
            continue;
        }
        const baseVel = pluckBaseVelocity(b);
        const vel = baseVel + ((px * 11) % 9) - 4;
        const dur = px % 3 === 0 ? 2.2 : 1.1; // alternating long/short
        notes.push(humanize([pick(pluckA, px % pluckA.length), b, dur, Math.max(40, Math.min(100, vel)), px]));
        px++;
    }
    return notes;
}

function createPluckPatternBNotes(): MidiNote[] {
    const notes: MidiNote[] = [];
    const pluckB = [C5, A4, F4, D5, G4, E5]; // descending 6-note counter-pattern (different length = phase)
    let pb = 0;
    // Pattern B: every 4.7 beats (different rate = shifting phase like Music for Airports)
    for (let b = 18; b < TB - 4; b += 4.7) {
        if (b < S.build1 && pb % 3 !== 0) {
            pb++;
            continue;
        } // sparse in intro
        if (b >= S.breakdown && b < S.final && pb % 3 !== 0) {
            pb++;
            continue;
        }
        const vel = b >= S.peak && b < S.breakdown ? 78 : 58;
        notes.push(humanize([pick(pluckB, pb % pluckB.length), b, 1.8, vel + ((pb * 7) % 5) - 2, pb + 200]));
        pb++;
    }
    return notes;
}

function createPluckConstellationNotes(): MidiNote[] {
    // Pluck Constellation — interlocking arpeggios at different rates (Eno-style)
    // Two interlocked patterns of different lengths create shifting phase relationships
    return [...createPluckPatternANotes(), ...createPluckPatternBNotes()];
}

function createBellDustNotes(): MidiNote[] {
    // Bell Dust — FM bell tones at irregular intervals, like wind chimes
    const notes: MidiNote[] = [];
    const bellPitches = [G5, D5, A5, E5, B4, Fs5, C5, G5];
    const bellSpacings = [26, 19, 23, 31, 17, 28]; // irregular spacing for organic feel
    let bellB = 8;
    let bs = 0;
    while (bellB < TB) {
        const param = pick(bellPitches, bs % bellPitches.length);
        const vel = 38 + ((bs * 11) % 15) + (bellB >= S.peak && bellB < S.breakdown ? 12 : 0);
        notes.push(humanize([param, bellB, 4, Math.min(85, vel), bs]));
        if (bs % 3 === 0) {
            // Second bell a 5th below, offset
            notes.push(humanize([pick(bellPitches, (bs + 4) % bellPitches.length), bellB + 8, 3, vel - 8, bs + 50]));
        }
        bellB += pick(bellSpacings, bs % bellSpacings.length);
        bs++;
    }
    return notes;
}

function sequencerPattern(b: number): readonly number[] {
    if (b < S.build1) {
        return [A3, E4]; // minimal pulse
    }
    if (b < S.peak) {
        return [A3, C4, E4, A3, D4]; // expanding
    }
    if (b < S.breakdown) {
        return [A3, C4, E4, G4, A4, G4, E4, D4]; // full Berlin pattern
    }
    if (b < S.final) {
        return [A3, E4, C4]; // stripped back
    }
    return [A3, C4, E4, G4, A4, E4]; // rebuilding
}

function sequencerStepAllowed(b: number, sx: number): boolean {
    if (b < S.build1 && sx % 4 !== 0) {
        return false;
    }
    const buildProgress = (b - S.build1) / (S.peak - S.build1);
    if (b >= S.build1 && b < S.peak && sx % 3 === 2 && buildProgress < 0.5) {
        return false;
    }
    if (b >= S.breakdown && b < S.final && sx % 3 !== 0) {
        return false;
    }
    return true;
}

function createCiabattaGrowlNotes(): MidiNote[] {
    // Berlin-school sequencer — hypnotic 16th-note pattern that evolves across sections.
    // Intro: 2-3 notes, sparse. Build: adds notes. Peak: full 8-note pattern. Break: stripped.
    const notes: MidiNote[] = [];
    let sx = 0;
    // 16th notes at 76bpm = step every 0.25 beats (but use ~1 beat spacing for musicality)
    for (let b = 6; b < TB; b += 1.0) {
        if (!sequencerStepAllowed(b, sx)) {
            sx++;
            continue;
        }
        const pat = sequencerPattern(b);
        const pi = sx % pat.length;
        // Accent pattern: emphasize downbeats
        const isAccent = pi === 0 || pi === 4;
        const baseVel = b >= S.peak && b < S.breakdown ? 80 : 60;
        const vel = isAccent ? baseVel + 15 : baseVel + ((sx * 13) % 9) - 4;
        notes.push(humanize([pick(pat, pi), b, 0.7, Math.max(40, Math.min(100, vel)), sx]));
        sx++;
    }
    return notes;
}

export function createNebulaDriftMotionNotes() {
    return {
        sweep: createSweepHorizonNotes(),
        warm: createWarmHaloNotes(),
        rise: createRisingMistNotes(),
        wild: createWildDriftNotes(),
        grainStutter: createGrainStutterNotes(),
        metalTick: createMetalTickNotes(),
        pluck: createPluckConstellationNotes(),
        bell: createBellDustNotes(),
        growl: createCiabattaGrowlNotes(),
    };
}
