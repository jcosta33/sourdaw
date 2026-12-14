export const BPM = 84;
export const TOTAL_BARS = 64;
export const BEATS_PER_BAR = 4;
export const TOTAL_BEATS = TOTAL_BARS * BEATS_PER_BAR;

export const SECTION = {
    rainIntro: 0,
    pocketA: 32,
    lanternHook: 96,
    tapeBreak: 144,
    finalPocket: 176,
    fadeOutro: 224,
    end: TOTAL_BEATS,
} as const;

/** Pads the arrangement actually performs. Sibling order is pad index 0..15. */
export const ACTIVE_TOASTER_PADS = {
    kick: 0,
    snare: 1,
    closedHat: 2,
    openHat: 3,
    clap: 4,
    rim: 5,
    lowTom: 6,
    shaker: 13,
} as const;

/** Eight-bar D-Dorian cycle. Each chord lasts two bars. */
export const HARMONY = [
    { root: 2, quality: 'min9', duration: 8, bass: 38, rhodes: [50, 53, 57, 60, 64], upper: [69, 72, 76] },
    { root: 7, quality: '7', duration: 8, bass: 43, rhodes: [53, 57, 59, 64, 67], upper: [67, 71, 74] },
    { root: 0, quality: 'maj7', duration: 8, bass: 36, rhodes: [48, 52, 55, 59, 62], upper: [67, 71, 74] },
    { root: 9, quality: 'min7', duration: 8, bass: 45, rhodes: [45, 52, 55, 60, 64], upper: [64, 67, 72] },
] as const;

/** Eight-bar Tape Drop. Each chord lasts two bars. */
export const BRIDGE_HARMONY = [
    { root: 10, quality: 'maj7', duration: 8, bass: 46, rhodes: [46, 53, 57, 60, 62], upper: [65, 69, 74] },
    { root: 9, quality: 'min7', duration: 8, bass: 45, rhodes: [45, 52, 55, 60, 64], upper: [64, 67, 72] },
    { root: 7, quality: 'min7', duration: 8, bass: 43, rhodes: [43, 50, 53, 58, 62], upper: [62, 65, 70] },
    { root: 9, quality: '7', duration: 8, bass: 45, rhodes: [45, 52, 55, 61, 64], upper: [64, 67, 73] },
] as const;

function chordAt<TChord>(chords: readonly TChord[], index: number): TChord {
    const chord = chords[index];
    if (chord === undefined) {
        throw new Error(`Amber Crumb is missing a chord at index ${index}`);
    }
    return chord;
}

/** The chord MIDI and the chord track both read, so Tape Drop cannot diverge. */
export function harmonyAtBeat(beat: number) {
    if (beat >= SECTION.tapeBreak && beat < SECTION.finalPocket) {
        return chordAt(BRIDGE_HARMONY, Math.floor((beat - SECTION.tapeBreak) / 8) % BRIDGE_HARMONY.length);
    }
    return chordAt(HARMONY, Math.floor(beat / 8) % HARMONY.length);
}
