export const SCALE_PATTERNS: Record<string, number[]> = {
    major: [0, 2, 4, 5, 7, 9, 11],
    minor: [0, 2, 3, 5, 7, 8, 10],
    harmonicMinor: [0, 2, 3, 5, 7, 8, 11],
    melodicMinor: [0, 2, 3, 5, 7, 9, 11],
    dorian: [0, 2, 3, 5, 7, 9, 10],
    phrygian: [0, 1, 3, 5, 7, 8, 10],
    lydian: [0, 2, 4, 6, 7, 9, 11],
    mixolydian: [0, 2, 4, 5, 7, 9, 10],
    pentatonicMajor: [0, 2, 4, 7, 9],
    pentatonicMinor: [0, 3, 5, 7, 10],
    blues: [0, 3, 5, 6, 7, 10],
    wholeTone: [0, 2, 4, 6, 8, 10],
    diminished: [0, 2, 3, 5, 6, 8, 9, 11],
    chromatic: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
};

export const SCALE_NAMES = Object.keys(SCALE_PATTERNS);

const SCALE_PATTERNS_BY_NAME: ReadonlyMap<string, readonly number[]> = new Map(Object.entries(SCALE_PATTERNS));

/** Scale names come from stored data, so read through a Map: a plain-object read resolves `__proto__` or `toString` to an Object.prototype member. */
export function getScalePattern(scaleName: string): readonly number[] | undefined {
    return SCALE_PATTERNS_BY_NAME.get(scaleName);
}

/** Display names for the `SCALE_PATTERNS` identifiers; option values stay the identifiers. */
export const SCALE_LABELS: Record<string, string> = {
    major: 'Major',
    minor: 'Minor',
    harmonicMinor: 'Harmonic Minor',
    melodicMinor: 'Melodic Minor',
    dorian: 'Dorian',
    phrygian: 'Phrygian',
    lydian: 'Lydian',
    mixolydian: 'Mixolydian',
    pentatonicMajor: 'Pentatonic Major',
    pentatonicMinor: 'Pentatonic Minor',
    blues: 'Blues',
    wholeTone: 'Whole Tone',
    diminished: 'Diminished',
    chromatic: 'Chromatic',
};

const SCALE_LABELS_BY_NAME: ReadonlyMap<string, string> = new Map(Object.entries(SCALE_LABELS));

export function getScaleLabel(scaleName: string): string {
    return SCALE_LABELS_BY_NAME.get(scaleName) ?? scaleName;
}

const CHROMATIC_PATTERN: readonly number[] = SCALE_PATTERNS.chromatic!;

export const KEY_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

const FLAT_MAJOR_KEY_ROOTS = new Set([1, 3, 5, 8, 10]); // Db, Eb, F, Ab, Bb

/** Offset in semitones from a scale root to its relative major root; omitted for neutral/symmetric scales. */
const RELATIVE_MAJOR_OFFSETS: ReadonlyMap<string, number> = new Map([
    ['major', 0],
    ['pentatonicMajor', 0],
    ['minor', 3],
    ['harmonicMinor', 3],
    ['melodicMinor', 3],
    ['pentatonicMinor', 3],
    ['blues', 3],
    ['dorian', 10],
    ['phrygian', 8],
    ['lydian', 7],
    ['mixolydian', 5],
]);

/** Returns true when a project key signature uses flats (e.g. F major, F minor, C minor, G dorian). */
export function keyUsesFlats(keyRoot: number, scaleName: string): boolean {
    const offset = RELATIVE_MAJOR_OFFSETS.get(scaleName);
    if (offset === undefined || !Number.isFinite(keyRoot)) {
        return false;
    }

    const normalizedRoot = ((Math.trunc(keyRoot) % 12) + 12) % 12;
    const relativeMajor = (normalizedRoot + offset) % 12;
    return FLAT_MAJOR_KEY_ROOTS.has(relativeMajor);
}

export function quantizeCentsToScale(cents: number, root: number, scaleName: string): number {
    const pattern = getScalePattern(scaleName) ?? CHROMATIC_PATTERN;
    const pc = (((Math.round(cents / 100) - root) % 12) + 12) % 12;

    if (pattern.includes(pc)) {
        return cents;
    }

    let bestDist = 12;
    let bestPc = pc;

    for (const scalePc of pattern) {
        const dist = Math.min(Math.abs(pc - scalePc), 12 - Math.abs(pc - scalePc));
        if (dist < bestDist) {
            bestDist = dist;
            bestPc = scalePc;
        }
    }

    const diff = (bestPc - pc) * 100;
    let actualDiff: number;
    if (Math.abs(diff) <= 600) {
        actualDiff = diff;
    } else if (diff > 0) {
        actualDiff = diff - 1200;
    } else {
        actualDiff = diff + 1200;
    }

    return cents + actualDiff;
}

const OCTAVE_STEPS = Array.from({ length: 12 }, (_, step) => step);

/**
 * The semitone of the scale nearest to a pitch, in cents; the lower one when two are as near. A pitch or root
 * that no semitone of the scale can be counted from gives the pitch back.
 */
export function nearestScaleSemitoneCents(cents: number, root: number, scaleName: string): number {
    const pattern = getScalePattern(scaleName) ?? CHROMATIC_PATTERN;
    const isInScale = (semitone: number): boolean => pattern.includes((((semitone - root) % 12) + 12) % 12);

    // A scale repeats every octave, so what one octave each way does not hold is not there.
    const below = OCTAVE_STEPS.map((step) => Math.floor(cents / 100) - step).find(isInScale);
    const above = OCTAVE_STEPS.map((step) => Math.ceil(cents / 100) + step).find(isInScale);
    if (below === undefined || above === undefined) {
        return cents;
    }

    if (above * 100 - cents < cents - below * 100) {
        return above * 100;
    }
    return below * 100;
}

export function quantizeMidiNoteToScale(note: number, root: number, scaleName: string): number {
    const pattern = getScalePattern(scaleName) ?? CHROMATIC_PATTERN;
    const pc = (((note - root) % 12) + 12) % 12;

    if (pattern.includes(pc)) {
        return note;
    }

    let bestDist = 12;
    let bestPc = pc;

    for (const scalePc of pattern) {
        const dist = Math.min(Math.abs(pc - scalePc), 12 - Math.abs(pc - scalePc));
        if (dist < bestDist) {
            bestDist = dist;
            bestPc = scalePc;
        }
    }

    const diff = bestPc - pc;
    let actualDiff: number;
    if (Math.abs(diff) <= 6) {
        actualDiff = diff;
    } else if (diff > 0) {
        actualDiff = diff - 12;
    } else {
        actualDiff = diff + 12;
    }

    const snapped = note + actualDiff;
    if (snapped >= MIN_MIDI_PITCH && snapped <= MAX_MIDI_PITCH) {
        return snapped;
    }
    return nearestInScalePitchInRange(note, root, pattern, actualDiff > 0 ? -1 : 1);
}

const MIN_MIDI_PITCH = 0;
const MAX_MIDI_PITCH = 127;

/** Walks from `note` in `direction` to the first in-scale pitch; used when the nearest degree lies outside MIDI range. */
function nearestInScalePitchInRange(note: number, root: number, pattern: readonly number[], direction: 1 | -1): number {
    let pitch = note;
    while (pitch >= MIN_MIDI_PITCH && pitch <= MAX_MIDI_PITCH) {
        if (pattern.includes((((pitch - root) % 12) + 12) % 12)) {
            return pitch;
        }
        pitch += direction;
    }
    return note;
}
