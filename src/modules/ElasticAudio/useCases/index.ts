// ElasticAudio/useCases — public contract surface for the elastic-audio editor
// and time-stretch algorithm-selection orchestration (ADR 0011 W4).

export { detectTransients } from './elasticAudio/detectTransients';
export { readClipTransientOnsets } from './elasticAudio/readClipTransientOnsets';
export { detectTransientsForClip } from './elasticAudio/detectTransientsForClip';
export { detectTransientsFromCommand } from './elasticAudio/detectTransientsFromCommand';
export { describeTransientDetectionFailure } from './elasticAudio/describeTransientDetectionFailure';
export { readProductTransientSourceLimitSeconds } from './elasticAudio/readProductTransientSourceLimitSeconds';
export { setElasticRootIdentityProvider } from './elasticAudio/setElasticRootIdentityProvider';
export { markElasticDetectionComplete } from './elasticAudio/markElasticDetectionComplete';
export { selectElasticMarkers } from './elasticAudio/selectElasticMarkers';
export { openElasticEditor } from './elasticAudio/openElasticEditor';
export { closeElasticEditor } from './elasticAudio/closeElasticEditor';
export { initElasticEditorSelectionFollow } from './elasticAudio/initElasticEditorSelectionFollow';
export { setElasticTool } from './elasticAudio/setElasticTool';
export { setElasticSensitivity } from './elasticAudio/setElasticSensitivity';
export { setElasticSensitivityRootIdentityCapture } from './elasticAudio/elasticSensitivityDependencies';
export { quantizeTransients } from './quantizeTransients';

export { enableWarping } from './audioWarping/enableWarping';
export { setWarpAlgorithm } from './audioWarping/setWarpAlgorithm';
export { setPitchShift } from './audioWarping/setPitchShift';
export { setDefaultAlgorithm } from './audioWarping/setDefaultAlgorithm';
export { getAlgorithmInfo } from './audioWarping/getAlgorithmInfo';
