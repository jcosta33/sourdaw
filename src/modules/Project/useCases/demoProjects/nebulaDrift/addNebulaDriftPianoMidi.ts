import { note } from '../demoUtils/note';

import { A3, B3, Bb3, C4, D3, D4, E3, E4, F3, F4, G2, G3, G4, TB } from './nebulaDriftConstants';
import { humanize } from './nebulaDriftHumanize';
import { pick } from './nebulaDriftPick';

import type { MidiNote } from '../../../models/DemoProjectTypes';

function createGrandCrystalNotes(): MidiNote[] {
    // Grand Crystal — sparse chord-root notes aligned with Warm Halo harmony.
    // 16 notes across 380 beats, dreamy barely-there velocity.
    // Warm Halo chord roots (cycle of 8, 38-beat spacing starting at beat 14):
    //   Am A3 | Cmaj C4 | Em E3 | Dm D3 | Fmaj F3 | G7 G2 | Am9 A3 | Bbmaj7 Bb3
    const crystalRoots = [A3, C4, E3, D3, F3, G2, A3, Bb3];
    const notes: MidiNote[] = [];
    for (let k = 0, b = 18; k < 16 && b < TB - 8; k++, b += 24) {
        const rootIdx = k % crystalRoots.length;
        const root = pick(crystalRoots, rootIdx);
        // Pair root + 5th above for a simple dyad — gentle piano voicing
        notes.push(humanize([root, b, 10, 40 + (k % 5) * 3, k + 900]));
        notes.push(humanize([root + 7, b + 1.8, 8, 34 + (k % 4) * 3, k + 920]));
    }
    return notes;
}

function createCrumbsHazeNotes(): MidiNote[] {
    // Crumbs Haze — short granular stabs in the Peak / Ridge section (148–232).
    const notes: MidiNote[] = [];
    const crumbPitches = [G3, C4, E4, G4, B3, D4, F4, A3, E4, C4, G4, D4];
    for (let k = 0; k < 12; k++) {
        const p = pick(crumbPitches, k % crumbPitches.length);
        // Spread across 84-beat Peak span, clip-relative (clip starts at S.peak)
        const rel = (k + 0.5) * (84 / 12) + ((k * 7) % 3) * 0.4;
        notes.push(note(p, rel, 0.125, 48 + ((k * 11) % 9)));
    }
    return notes;
}

export function createNebulaDriftPianoNotes() {
    return {
        grandCrystal: createGrandCrystalNotes(),
        crumbsHaze: createCrumbsHazeNotes(),
    };
}
