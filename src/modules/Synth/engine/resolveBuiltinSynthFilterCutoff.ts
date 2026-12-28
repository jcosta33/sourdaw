import { MAX_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';
import { MAX_MIDI_DATA_7BIT } from '#/utils/midiData';
import { STANDARD_A4_HZ } from '#/utils/pitch';

type ResolveBuiltinSynthFilterCutoffInput = {
    cutoff: number;
    velocity: number;
    velocitySensitivity: number | undefined;
    frequency: number;
    pressure: number | undefined;
};

/** The filter frequency one note opens to for a given cutoff setting, before its filter envelope. */
export function resolveBuiltinSynthFilterCutoff({
    cutoff,
    velocity,
    velocitySensitivity,
    frequency,
    pressure,
}: ResolveBuiltinSynthFilterCutoffInput): number {
    // Velocity → filter brightness: harder hits open the filter more.
    // When explicitly provided (including 0), use linear sensitivity scaling:
    // 0 sens = always full (disabled), 1 sens = full range (0 to 1).
    // When undefined (legacy callers), fall back to legacy default (0.3 + 0.7 * vel/127).
    let velocityScale: number;
    if (velocitySensitivity !== undefined) {
        velocityScale = 1 - velocitySensitivity + velocitySensitivity * (velocity / MAX_MIDI_DATA_7BIT);
    } else {
        velocityScale = 0.3 + 0.7 * (velocity / MAX_MIDI_DATA_7BIT);
    }
    // Pitch tracking: higher notes are naturally brighter (scale by sqrt of freq ratio)
    const pitchScale = Math.sqrt(frequency / STANDARD_A4_HZ);
    const scaled = Math.min(cutoff * velocityScale * pitchScale, MAX_AUDIBLE_FREQ_HZ);
    if (pressure === undefined) {
        return scaled;
    }
    return Math.min(MAX_AUDIBLE_FREQ_HZ, scaled + (pressure / MAX_MIDI_DATA_7BIT) * 2000);
}
