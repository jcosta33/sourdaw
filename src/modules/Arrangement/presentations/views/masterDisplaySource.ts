/** Everything the master display reads from the audio engines. */

import { getMasterPeakLevel, getMasterSpectrumAnalyser, isNativeCarryingTracks } from '#/modules/AudioEngine/useCases';

export type MasterSpectrum = { data: Uint8Array<ArrayBuffer>; sampleRate: number };

export type MasterDisplaySource = {
    /** The output meter's reading for this frame, or `null` where nothing measures. */
    readLevel: (frameTime: DOMHighResTimeStamp) => number | null;
    /** `null` where there is no analyser to read. */
    readSpectrum: () => MasterSpectrum | null;
    /** Whether the spectrum hears every track. The analyser is Web Audio's, so it misses native ones. */
    isSpectrumWholeMix: () => boolean;
};

/** One buffer for as long as the display runs; it is made again only if the analyser's size changes. */
export function createMasterDisplaySource(): MasterDisplaySource {
    let spectrum: MasterSpectrum | null = null;

    return {
        readLevel: getMasterPeakLevel,
        readSpectrum: () => {
            const analyser: AnalyserNode | undefined = getMasterSpectrumAnalyser();
            if (!analyser) {
                return null;
            }
            if (spectrum?.data.length !== analyser.frequencyBinCount) {
                spectrum = { data: new Uint8Array(analyser.frequencyBinCount), sampleRate: 0 };
            }
            spectrum.sampleRate = analyser.context.sampleRate;
            analyser.getByteFrequencyData(spectrum.data);
            return spectrum;
        },
        isSpectrumWholeMix: () => !isNativeCarryingTracks(),
    };
}
