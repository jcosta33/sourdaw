import { A2, A4, A5, B4, C5, D3, D4, D5, E3, E4, E5, Fs4, Fs5, G2, G4, G5, S, TB } from './nebulaDriftConstants';
import { humanize } from './nebulaDriftHumanize';
import { pick } from './nebulaDriftPick';

import type { MidiNote } from '../../../models/DemoProjectTypes';

const SITAR_PHRASE_A = [A4, C5, D5, E5, Fs5, E5, D5, C5, A4, G4, A4]; // Dorian ascent
const SITAR_PHRASE_B = [E5, D5, C5, A4, B4, C5, A4, G4, E4, D4, E4, A4]; // answer w/ suspension
const SITAR_PHRASE_C = [A5, G5, E5, Fs5, A5, G5, D5, E5, Fs5, G5, A5, E5]; // ecstatic peak
const SITAR_PHRASE_D = [E5, D5, C5, B4, A4, G4, Fs4, E4, D4, A4]; // reflective outro descent

function sitarPhrase(bm: number): readonly number[] {
    if (bm < S.build1) {
        return SITAR_PHRASE_A;
    }
    if (bm < S.peak) {
        return SITAR_PHRASE_B;
    }
    if (bm < S.breakdown) {
        return SITAR_PHRASE_C;
    }
    if (bm < S.final) {
        return SITAR_PHRASE_D;
    }
    return SITAR_PHRASE_A;
}

function sitarBaseVelocity(bm: number): number {
    if (bm >= S.peak && bm < S.breakdown) {
        return 88;
    }
    if (bm >= S.build1) {
        return 76;
    }
    return 65;
}

function sitarDuration(pi: number): number {
    if (pi % 3 === 0) {
        return 4.2;
    }
    if (pi % 3 === 1) {
        return 2.4;
    }
    return 3.5;
}

function sitarStep(bm: number): number {
    if (bm >= S.peak && bm < S.breakdown) {
        return 2.6;
    }
    if (bm >= S.build1) {
        return 3.5;
    }
    return 5.2;
}

function createNaanSitarNotes(): MidiNote[] {
    // Naan Sitar — the track's main hook. A Dorian-flavored melody with yearning intervals.
    // Phrase A: ascending call with Dorian 6th (F#). Phrase B: answer with suspended resolution.
    // Phrase C (peak): ecstatic high register. Phrase D (outro): reflective descent.
    const notes: MidiNote[] = [];
    let mx = 0;
    let bm = 44;
    while (bm < TB - 10) {
        const phrase = sitarPhrase(bm);
        const inBreak = bm >= S.breakdown && bm < S.final - 16;
        if (!inBreak) {
            const pi = mx % phrase.length;
            // Velocity: wide dynamic range, louder at peak
            const baseVel = sitarBaseVelocity(bm);
            const velVar = ((mx * 17) % 11) - 5; // -5 to +5
            const vel = Math.max(40, Math.min(100, baseVel + velVar));
            // Duration varies: some long, some short for articulation
            const dur = sitarDuration(pi);
            // Rests: skip every 7th note for breathing room
            if (mx % 7 !== 6) {
                notes.push(humanize([pick(phrase, pi), bm, dur, vel, mx + 100]));
            }
        }
        mx++;
        bm += sitarStep(bm);
    }
    return notes;
}

const SYNC_PHRASE_A = [E5, G5, Fs5, D5, E5, A4, B4, D5]; // Mixolydian response
const SYNC_PHRASE_B = [A5, G5, E5, D5, C5, D5, E5, G5, A5, Fs5]; // peak counterpoint

function syncPhrase(b: number): readonly number[] {
    if (b >= S.peak && b < S.breakdown) {
        return SYNC_PHRASE_B;
    }
    return SYNC_PHRASE_A;
}

function syncDuration(pi: number): number {
    if (pi % 4 === 0) {
        return 3.8;
    }
    if (pi % 4 === 2) {
        return 1.6;
    }
    return 2.8;
}

function createLeadSyncNotes(): MidiNote[] {
    // Lead Sync — countermelody, responds to Sitar. Mixolydian flavor, more legato.
    const notes: MidiNote[] = [];
    let sy = 0;
    for (let b = 92; b < TB - 8; b += 4.2) {
        if (b >= S.breakdown && b < S.final && sy % 3 !== 0) {
            sy++;
            continue;
        }
        const phrase = syncPhrase(b);
        const pi = sy % phrase.length;
        // Wider velocity range, accents on phrase starts
        const baseVel = b >= S.peak && b < S.breakdown ? 82 : 65;
        const vel = pi === 0 ? baseVel + 12 : baseVel + ((sy * 13) % 7) - 3;
        // Longer notes for legato feel
        const dur = syncDuration(pi);
        notes.push(humanize([pick(phrase, pi), b, dur, Math.max(40, Math.min(100, vel)), sy + 200]));
        sy++;
    }
    return notes;
}

function bassDuration(bi: number): number {
    if (bi % 4 === 0) {
        return 3.2;
    }
    if (bi % 4 === 2) {
        return 0.8;
    }
    return 1.6;
}

function createReeseBassNotes(): MidiNote[] {
    // Bass — Berlin-school root movement with syncopation and rests for breathing
    const notes: MidiNote[] = [];
    const bassRoots = [A2, A2, E3, A2, G2, A2, D3, E3]; // harmonic foundation
    let bi = 0;
    for (let b: number = S.build1; b < TB; b += 2) {
        const step = Math.floor(b / 2) % 8;
        const root = bassRoots[step] ?? A2;
        // Vary duration more: longer sustained notes and short staccato
        const dur = bassDuration(bi);
        // More varied velocity (40-95 range)
        const baseVel = b >= S.peak && b < S.breakdown ? 85 : 68;
        const vel = bi % 4 === 0 ? baseVel + 8 : baseVel - 10 + ((bi * 7) % 11);
        // More rests: skip ~20% of notes for groove
        if (bi % 5 === 4 || (b >= S.breakdown && b < S.final && bi % 3 !== 0)) {
            bi++;
            continue;
        }
        notes.push(humanize([root, b, dur, Math.max(40, Math.min(95, vel)), bi + 300]));
        bi++;
    }
    return notes;
}

export function createNebulaDriftLeadsNotes() {
    return {
        leadMoog: createNaanSitarNotes(),
        leadSync: createLeadSyncNotes(),
        bass: createReeseBassNotes(),
    };
}
