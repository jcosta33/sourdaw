import {
    type AnalyzeCrossTrackMaskingInput,
    type CrossTrackMaskingResult,
} from '../models/RelationalMixDiagnosticsTypes';
import { computeCrossTrackMasking } from '../services/agentObjectiveAnalysis/computeCrossTrackMasking';

/**
 * Detects time-aligned pairwise cross-track frequency masking across the 29
 * ISO 1/3-octave bands, reporting only conflicts where both tracks are
 * simultaneously active in the same time frame and frequency band.
 */
export function analyzeCrossTrackMasking(input: AnalyzeCrossTrackMaskingInput): CrossTrackMaskingResult {
    return computeCrossTrackMasking(input);
}
