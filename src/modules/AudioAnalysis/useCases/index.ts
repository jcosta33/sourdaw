// AudioAnalysis/useCases — public contract surface for cross-module use-case access.
// Re-exports only from files within this folder. See docs/architecture/03-typescript-module.md §3.3.

export { getAnalysisHandlers } from './getAnalysisHandlers';
export { setMixAnalysisDisplayLifecycle } from './setMixAnalysisDisplayLifecycle';

export { separateStems } from './audioAi/separateStems';
export { isStemSeparationAvailable } from './audioAi/isStemSeparationAvailable';

export { summarizeFeatures } from './summarizeFeatures';

export { analyzeAgentRenderReceipt } from './analyzeAgentRenderReceipt';
export { analyzeAgentAuditionBuffer } from './analyzeAgentAuditionBuffer';
export { getAgentMeasurementMetricIds } from './getAgentMeasurementMetricIds';
export { measureAgentScopeRender } from './measureAgentScopeRender';
export { compareAgentScopeMeasurements } from './compareAgentScopeMeasurements';
export { analyzeAgentReferenceBuffer } from './analyzeAgentReferenceBuffer';
export { compareAgentReferenceToProject } from './compareAgentReferenceToProject';
export { measureThirdOctaveProfile } from './measureThirdOctaveProfile';
export { analyzeCrossTrackMasking } from './analyzeCrossTrackMasking';
export { analyzeRelationalMixDiagnostics } from './analyzeRelationalMixDiagnostics';

export { audioToMidi } from './audioToMidi';
export { detectOnsets } from './detectOnsets';

export { insertPolyphonicMidiNotes } from './insertPolyphonicMidiNotes';

export { detectKey } from './keyDetection';
export { describeDetectedKey } from './describeDetectedKey';

export { detectDominantPitch } from './pitchDetection';

export { polyphonicAudioToMidi } from './polyphonicAudioToMidi';

export { analyzeMix as analyzeCurrentMix } from './referenceMixComparison/analyzeMix/analyzeMix';

export { compareToReference } from './referenceMixComparison/compareToReference';

export { detectTempo } from './tempoDetection';
