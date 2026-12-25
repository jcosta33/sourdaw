import { measureAgentScopeRender } from '#/modules/AudioAnalysis/useCases';

import { readAuditionLoudness } from '../validators/auditionProofValues';

/** The integrated loudness of a kept audition excerpt, or `null` when it has none. */
export function measureAuditionLoudness(buffer: AudioBuffer): number | null {
    // Not a planned reduction: it reads the excerpt that is kept, so the measurement budget does not count it.
    return readAuditionLoudness(measureAgentScopeRender(buffer, ['integratedLoudness']).integratedLoudness);
}
