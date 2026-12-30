/**
 * Which stretch of Fermenter's recent output the waveform shows.
 */
import { SPECTRUM_FLOOR_DB } from './FermenterSpectrum';

export const WAVEFORM_SPAN_SECONDS = 0.02;

/** The loudest sample that still counts as nothing: the bottom of the spectrum's scale. */
const SILENT_AMPLITUDE = 10 ** (SPECTRUM_FLOOR_DB / 20);

/**
 * The last 20 ms, moved back to the latest rising zero crossing that still has 20 ms after it, so that a held
 * note stands still. Without one, the last 20 ms as they are. Null where the stretch is silent.
 */
export function waveformWindow(samples: Float32Array, sampleRate: number): Float32Array | null {
    const span = Math.min(samples.length, Math.round(WAVEFORM_SPAN_SECONDS * sampleRate));
    const latestStart = samples.length - span;

    let start = latestStart;
    let previous = 0;
    let index = 0;
    for (const sample of samples.subarray(0, latestStart + 1)) {
        if (previous < 0 && sample >= 0) {
            start = index;
        }
        previous = sample;
        index++;
    }

    const shown = samples.subarray(start, start + span);
    return shown.some((sample) => Math.abs(sample) > SILENT_AMPLITUDE) ? shown : null;
}
