import { overlapRange, type Comparison, type SignalData } from './compareSignals';
import { mixToMono } from './dsp';
import { encodePng } from './encodePng';
import { replaceNonFinite } from './nonFiniteMetrics';
import { chooseHop, computeSpectrogram, renderDifference, renderSpectrogram } from './spectrogram';

/** The mono signal an image draws: a NaN or infinite sample has no colour, so it holds the value before it. */
function drawnMono(signal: SignalData): Float32Array {
    return mixToMono(replaceNonFinite(signal.channels, signal.length), signal.length);
}

export function renderSpectrogramPng(signal: SignalData): Uint8Array {
    const mid = drawnMono(signal);
    const spectrogram = computeSpectrogram(mid, signal.sampleRate, chooseHop(mid.length));
    return encodePng(spectrogram.width, spectrogram.height, renderSpectrogram(spectrogram));
}

/** |capture - reference| spectrogram over the range where the two overlap once aligned. */
export function renderDifferencePng(capture: SignalData, reference: SignalData, comparison: Comparison): Uint8Array {
    const range = overlapRange(capture.length, reference.length, comparison.lagSamples);
    const captureMid = drawnMono(capture).subarray(range.captureStart, range.captureStart + range.length);
    const referenceMid = drawnMono(reference).subarray(range.referenceStart, range.referenceStart + range.length);
    const hop = chooseHop(range.length);
    const captureSpectrogram = computeSpectrogram(captureMid, capture.sampleRate, hop);
    const referenceSpectrogram = computeSpectrogram(referenceMid, reference.sampleRate, hop);
    return encodePng(
        captureSpectrogram.width,
        captureSpectrogram.height,
        renderDifference(captureSpectrogram, referenceSpectrogram)
    );
}
