/**
 * High-resolution FFT analyser sizing shared by the master and per-track
 * spectrum taps. At 48 kHz, `fftSize = 4096` gives 2048 bins at 11.71875 Hz
 * spacing — fine enough to resolve sub-bass below 100 Hz — whereas the
 * 256-point meter analysers step in 187.5 Hz bins and draw nothing below 188 Hz.
 */
export const SPECTRUM_ANALYSER_FFT_SIZE = 4096;
export const SPECTRUM_ANALYSER_SMOOTHING = 0.8;

/** Builds one 4096-point smoothed AnalyserNode dedicated to spectral displays. */
export function createSpectrumAnalyser(context: BaseAudioContext): AnalyserNode {
    const analyser = context.createAnalyser();
    analyser.fftSize = SPECTRUM_ANALYSER_FFT_SIZE;
    analyser.smoothingTimeConstant = SPECTRUM_ANALYSER_SMOOTHING;
    return analyser;
}
