import { measureAgentScopeRender } from '#/modules/AudioAnalysis/useCases';

import { readAuditionLoudness } from '../validators/auditionProofValues';

/** The integrated loudness of a kept audition excerpt, or why it cannot be matched. */
export function measureAuditionLoudness(buffer: AudioBuffer): number | 'too-short' | 'silent' | 'unknown' {
    // Not a planned reduction: it reads the excerpt that is kept, so the measurement budget does not count it.
    const result = measureAgentScopeRender(buffer, ['integratedLoudness']).integratedLoudness;
    const value = readAuditionLoudness(result);
    if (value !== null) {
        return value;
    }
    if (result?.status === 'unavailable') {
        if (result.reason === 'too-short') {
            return 'too-short';
        }
        if (result.reason === 'silent' || result.reason === 'below-gate') {
            return 'silent';
        }
    }
    return 'unknown';
}
