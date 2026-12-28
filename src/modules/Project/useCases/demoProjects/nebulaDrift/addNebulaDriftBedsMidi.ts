import { A2, A3, A4, A5, B4, C4, C5, D3, D5, E3, E4, E5, F3, F4, Fs5, G2, G4, G5, S, TB } from './nebulaDriftConstants';
import { humanize } from './nebulaDriftHumanize';
import { pick } from './nebulaDriftPick';

import type { MidiNote } from '../../../models/DemoProjectTypes';

function createSubDroneNotes(): MidiNote[] {
    const notes: MidiNote[] = [];
    for (let b = 0, state = 0; b < TB; b += 20, state++) {
        notes.push(humanize([A2, b, 22, 84, state]));
    }
    return notes;
}

function createDarkMistNotes(): MidiNote[] {
    // Dark Mist — evolving 5ths and 7ths, wider velocity range for more drama
    const notes: MidiNote[] = [];
    const darkIntervals = [
        [E3, A3],
        [D3, A3],
        [E3, B4],
        [G2, D3],
        [A2, E3],
        [F3, C4],
    ] as const;
    for (let b = 6, state = 0; b < TB; b += 28, state++) {
        const pair = pick(darkIntervals, state % darkIntervals.length);
        const vel1 = b >= S.peak && b < S.breakdown ? 88 : 72;
        const vel2 = vel1 - 8;
        notes.push(humanize([pair[0], b, 24, vel1 + ((state * 5) % 7) - 3, state]));
        notes.push(humanize([pair[1], b + 5.5, 18, vel2 + ((state * 3) % 5) - 2, state + 40]));
    }
    return notes;
}

function createGrainHazeNotes(): MidiNote[] {
    // Grain Haze — slow granular texture drifting through a pitch field
    const notes: MidiNote[] = [];
    const grainPitches = [G4, A4, D5, E4, C5, G4, B4, F4]; // wider pitch palette
    for (let b = 0, state = 0; b < TB; b += 12, state++) {
        const param = pick(grainPitches, state % grainPitches.length);
        const vel = 48 + (state % 6) * 4 + (b >= S.peak ? 10 : 0);
        notes.push(humanize([param, b, 9, Math.min(90, vel), state]));
    }
    return notes;
}

function createEtherealVeilNotes(): MidiNote[] {
    // Ethereal Veil — slow drifting intervals, suspended feel
    const notes: MidiNote[] = [];
    const veilPitches = [
        [E5, C5],
        [D5, A4],
        [G5, E5],
        [A5, E5],
        [Fs5, D5],
        [E5, B4],
    ] as const;
    for (let b = 3, state = 0; b < TB; b += 20, state++) {
        const vp = pick(veilPitches, state % veilPitches.length);
        notes.push(humanize([vp[0], b, 16, 52 + ((state * 3) % 9), state]));
        if (state % 2 === 1 || b >= S.peak) {
            notes.push(humanize([vp[1], b + 7, 10, 44 + ((state * 5) % 7), state + 11]));
        }
    }
    return notes;
}

export function createNebulaDriftBedsNotes() {
    return {
        sub: createSubDroneNotes(),
        dark: createDarkMistNotes(),
        grain: createGrainHazeNotes(),
        veil: createEtherealVeilNotes(),
    };
}
