import {
    type AnalyzeRelationalMixDiagnosticsInput,
    type RelationalMixDiagnosticsResult,
} from '../models/RelationalMixDiagnosticsTypes';
import { computeRelationalMixDiagnostics } from '../services/agentObjectiveAnalysis/computeRelationalMixDiagnostics';

/**
 * Computes whole-mix relational diagnostics across tracks, optional master
 * render, and optional arrangement sections: per-track loudness/stereo/spectral
 * profiles, section contrast, loudness ranking, pan spread, low-end mono
 * warnings, and ranked cross-track masking hotspots.
 */
export function analyzeRelationalMixDiagnostics(
    input: AnalyzeRelationalMixDiagnosticsInput
): RelationalMixDiagnosticsResult {
    return computeRelationalMixDiagnostics(input);
}
