import { getAgentMeasurementArtifacts } from './getAgentMeasurementArtifacts';
import { readAgentAuditionPairId } from './readAgentAuditionPairId';

/**
 * Both kept sides of the pair over these two renders, or null once it was evicted or expired. When the
 * change left the audio as it was, the one artifact is both sides.
 */
export function getAgentAuditionPair(input: { baselineAddress: string; previewAddress: string }, now = Date.now()) {
    const pairId = readAgentAuditionPairId(input.baselineAddress, input.previewAddress);
    const kept = getAgentMeasurementArtifacts(now).filter((artifact) => artifact.pairId === pairId);
    const baseline = kept.find((artifact) => artifact.contentAddress === input.baselineAddress);
    const preview = kept.find((artifact) => artifact.contentAddress === input.previewAddress);
    if (baseline === undefined || preview === undefined) {
        return null;
    }
    return { baseline, preview };
}
