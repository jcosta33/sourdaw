/** Window of the no-SAB fallback meter, in samples (~5.3 ms at 48 kHz), matching the strip analyser. */
export const FALLBACK_METER_FFT_SIZE = 256;

/**
 * Per-channel fallback meter for a strip without SharedArrayBuffer: a stereo
 * splitter taps the pan output the meter worklet would scan, and each channel
 * feeds its own analyser, so each analyser's time-domain data is exactly that
 * channel's samples. An AnalyserNode fed the stereo bus directly down-mixes its
 * input to mono before analysis — its peak would be peak((L+R)/2), reading any
 * panned signal low against the worklet meter and the native engine's
 * `pair_peak` (#5035).
 */
export type AnalyserFallbackMeter = {
    splitter: ChannelSplitterNode;
    analysers: readonly [AnalyserNode, AnalyserNode];
    buffers: readonly [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>];
};

export function createAnalyserFallbackMeter(context: AudioContext, panNode: StereoPannerNode): AnalyserFallbackMeter {
    const splitter = context.createChannelSplitter(2);
    const leftAnalyser = context.createAnalyser();
    const rightAnalyser = context.createAnalyser();
    leftAnalyser.fftSize = FALLBACK_METER_FFT_SIZE;
    rightAnalyser.fftSize = FALLBACK_METER_FFT_SIZE;
    panNode.connect(splitter);
    splitter.connect(leftAnalyser, 0, 0);
    splitter.connect(rightAnalyser, 1, 0);
    return {
        splitter,
        analysers: [leftAnalyser, rightAnalyser],
        buffers: [new Float32Array(FALLBACK_METER_FFT_SIZE), new Float32Array(FALLBACK_METER_FFT_SIZE)],
    };
}

/** Loudest absolute sample one channel's time-domain data holds, passing over any NaN. */
export function channelPeak(buffer: Float32Array): number {
    let peak = 0;
    for (const sample of buffer) {
        const magnitude = Math.abs(sample);
        // NaN compares false, where `Math.max` would hand it on as the peak.
        if (magnitude > peak) {
            peak = magnitude;
        }
    }
    return peak;
}
