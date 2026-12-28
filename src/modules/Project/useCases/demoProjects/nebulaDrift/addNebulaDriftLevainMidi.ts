import {
    A3,
    A4,
    A5,
    B4,
    C4,
    C5,
    D3,
    D4,
    D5,
    E3,
    E4,
    E5,
    F3,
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

function createLevainHighNotes(): MidiNote[] {
    // Levain High — lyrical melody with wider intervals, Dorian touches
    const notes: MidiNote[] = [];
    const highMelody = [E5, Fs5, G5, A5, G5, E5, D5, B4, A4, C5, E5, G5, Fs5, D5, E5, A5];
    let hi = 0;
    for (let b = 22; b < TB - 8; b += 5.8) {
        if (hi % 7 === 5) {
            hi++;
            continue;
        }
        const vel = 52 + (hi % 5) * 6 + (b >= S.peak && b < S.breakdown ? 16 : 0);
        const dur = hi % 3 === 0 ? 4.5 : 2.5;
        notes.push(humanize([pick(highMelody, hi % highMelody.length), b, dur, Math.min(98, vel), hi + 400]));
        hi++;
    }
    return notes;
}

function createLevainMidNotes(): MidiNote[] {
    // Levain Mid — counterpoint moving in contrary motion to High
    const notes: MidiNote[] = [];
    const midMelody = [A4, G4, E4, D4, C4, D4, E4, Fs4, G4, A4, B4, C5, D5, C5, A4, G4];
    let mi = 0;
    for (let b = 28; b < TB - 10; b += 6.4) {
        if (mi % 8 === 6) {
            mi++;
            continue;
        }
        const vel = 58 + ((mi * 7) % 9) + (b >= S.peak ? 10 : 0);
        notes.push(humanize([pick(midMelody, mi % midMelody.length), b, 4.2, Math.min(95, vel), mi + 500]));
        mi++;
    }
    return notes;
}

function createLevainLowNotes(): MidiNote[] {
    // Levain Low — slow pedal tones with 5th movement
    const notes: MidiNote[] = [];
    const lowRoots = [A3, E3, D3, A3, G2, A3, F3, E3]; // harmonic rhythm
    for (let b = 4, state = 0; b < TB; b += 16, state++) {
        const root = pick(lowRoots, state % lowRoots.length);
        notes.push(humanize([root, b, 12, 72 + ((state * 5) % 7) - 3, state + 600]));
        if (state % 2 === 1) {
            notes.push(humanize([root + 7, b + 6, 6, 64, state + 601])); // 5th above
        }
    }
    return notes;
}

function createLevainCallNotes(): MidiNote[] {
    // Levain Call — longer phrases with dramatic arc
    const notes: MidiNote[] = [];
    const callMelody = [D5, E5, Fs5, G5, A5, G5, E5, D5, C5, A4];
    for (let b = 32, state = 0; b < TB; b += 30, state++) {
        const len = Math.min(4, callMelody.length);
        for (let node = 0; node < len; node++) {
            const vel = 55 + node * 3 + (b >= S.peak ? 12 : 0);
            notes.push(
                humanize([
                    pick(callMelody, (state * 3 + node) % callMelody.length),
                    b + node * 4.5,
                    4,
                    vel,
                    state * 10 + node + 700,
                ])
            );
        }
    }
    return notes;
}

function createLevainAnswerNotes(): MidiNote[] {
    // Levain Answer — response phrases in lower register
    const notes: MidiNote[] = [];
    const answerMelody = [C5, B4, G4, A4, E4, D4, E4, G4, A4, C5];
    for (let b = 48, state = 0; b < TB; b += 34, state++) {
        const len = Math.min(3, answerMelody.length);
        for (let node = 0; node < len; node++) {
            const vel = 52 + node * 4 + (b >= S.peak ? 10 : 0);
            notes.push(
                humanize([
                    pick(answerMelody, (state * 2 + node) % answerMelody.length),
                    b + node * 5.2,
                    5,
                    vel,
                    state * 10 + node + 800,
                ])
            );
        }
    }
    return notes;
}

export function createNebulaDriftLevainNotes() {
    return {
        levainHigh: createLevainHighNotes(),
        levainMid: createLevainMidNotes(),
        levainLow: createLevainLowNotes(),
        levainCall: createLevainCallNotes(),
        levainAnswer: createLevainAnswerNotes(),
    };
}
