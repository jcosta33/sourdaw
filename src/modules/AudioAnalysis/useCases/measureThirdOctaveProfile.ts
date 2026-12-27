import { type ThirdOctaveProfileResult } from '../models/RelationalMixDiagnosticsTypes';
import { computeThirdOctaveProfile } from '../services/agentObjectiveAnalysis/computeThirdOctaveProfile';
import { readRenderChannels } from '../services/agentObjectiveAnalysis/readRenderChannels';

/**
 * Computes a 29-band ISO 266 1/3-octave spectral profile (25 Hz to 16 kHz)
 * using an 8192-point Hann-windowed multi-frame FFT over the full buffer.
 */
export function measureThirdOctaveProfile(buffer: AudioBuffer): ThirdOctaveProfileResult {
    const channels = readRenderChannels(buffer);
    return computeThirdOctaveProfile({
        channels,
        length: buffer.length,
        sampleRate: buffer.sampleRate,
    });
}
