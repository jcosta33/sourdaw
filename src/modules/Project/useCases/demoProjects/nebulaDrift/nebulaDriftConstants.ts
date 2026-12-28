export const TB = 380;
export const bpm = 76;

export const G2 = 43;
export const A2 = 45;
export const D3 = 50;
export const E3 = 52;
export const F3 = 53;
export const G3 = 55;
export const A3 = 57;
export const Bb3 = 58;
export const B3 = 59;
export const C4 = 60;
export const D4 = 62;
export const E4 = 64;
export const F4 = 65;
export const Fs4 = 66;
export const G4 = 67;
export const A4 = 69;
export const B4 = 71;
export const C5 = 72;
export const D5 = 74;
export const E5 = 76;
export const Fs5 = 78;
export const G5 = 79;
export const A5 = 81;

/** Section boundaries (beats) for generative patterns */
export const S = {
    intro: 0,
    build1: 72,
    peak: 148,
    breakdown: 232,
    final: 304,
    end: TB,
} as const;

/** Muted pad / clip tints for the Toaster (low chroma; avoids bright default PAD_COLORS). */
export const NEBULA_TOASTER_PAD_COLORS: readonly string[] = Array.from({ length: 16 }, (_, index) => {
    const h = Math.round((index * 360) / 16);
    return `oklch(0.415 0.036 ${h})`;
});

/** Sub drone: starts at 0%, creeps up very slowly, capped at 5% by the end.
 *  Intentionally barely audible — felt more than heard as a foundation. */
export function subDroneGainKeyframes(tb: number) {
    return [
        { beat: 0, value: 0, curve: 'linear' as const, tension: 0 },
        { beat: 56, value: 0.003, curve: 'smooth' as const, tension: 0.52 },
        { beat: S.build1, value: 0.01, curve: 'smooth' as const, tension: 0.48 },
        { beat: S.peak, value: 0.024, curve: 'smooth' as const, tension: 0.42 },
        { beat: S.breakdown, value: 0.036, curve: 'smooth' as const, tension: 0.38 },
        { beat: S.final, value: 0.046, curve: 'smooth' as const, tension: 0.34 },
        { beat: tb, value: 0.05, curve: 'linear' as const, tension: 0 },
    ];
}
