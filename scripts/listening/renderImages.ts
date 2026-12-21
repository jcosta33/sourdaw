import { overlapRange, type Comparison, type SignalData } from './compareSignals';
import { mixToMono } from './dsp';
import { encodePng } from './encodePng';
import { chooseHop, computeSpectrogram, renderDifference, renderSpectrogram } from './spectrogram';

export function renderSpectrogramPng(signal: SignalData): Uint8Array {
    const mid = mixToMono(signal.channels, signal.length);
    const spectrogram = computeSpectrogram(mid, signal.sampleRate, chooseHop(mid.length));
    return encodePng(spectrogram.width, spectrogram.height, renderSpectrogram(spectrogram));
}

/** |capture - reference| spectrogram over the range where the two overlap once aligned. */
export function renderDifferencePng(capture: SignalData, reference: SignalData, comparison: Comparison): Uint8Array {
    const range = overlapRange(capture.length, reference.length, comparison.lagSamples);
    const captureMid = mixToMono(capture.channels, capture.length).subarray(
        range.captureStart,
        range.captureStart + range.length
    );
    const referenceMid = mixToMono(reference.channels, reference.length).subarray(
        range.referenceStart,
        range.referenceStart + range.length
    );
    const hop = chooseHop(range.length);
    const captureSpectrogram = computeSpectrogram(captureMid, capture.sampleRate, hop);
    const referenceSpectrogram = computeSpectrogram(referenceMid, reference.sampleRate, hop);
    return encodePng(
        captureSpectrogram.width,
        captureSpectrogram.height,
        renderDifference(captureSpectrogram, referenceSpectrogram)
    );
}
