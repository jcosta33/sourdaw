import { handleCloseElasticEditor } from '../handlers/finalFeature/handleCloseElasticEditor';
import { handleElasticSetSensitivity } from '../handlers/finalFeature/handleElasticSetSensitivity';
import { handleElasticSetTool } from '../handlers/finalFeature/handleElasticSetTool';
import { handleGetLatencyReport } from '../handlers/finalFeature/handleGetLatencyReport';
import { handleOpenElasticEditor } from '../handlers/finalFeature/handleOpenElasticEditor';
import { handleSetWarpAlgorithm } from '../handlers/finalFeature/handleSetWarpAlgorithm';
import { handleSetWarpPitchShift } from '../handlers/finalFeature/handleSetWarpPitchShift';

export type FinalFeatureHandlersMap = {
    closeElasticEditor: typeof handleCloseElasticEditor;
    elasticSetSensitivity: typeof handleElasticSetSensitivity;
    elasticSetTool: typeof handleElasticSetTool;
    getLatencyReport: typeof handleGetLatencyReport;
    openElasticEditor: typeof handleOpenElasticEditor;
    setWarpAlgorithm: typeof handleSetWarpAlgorithm;
    setWarpPitchShift: typeof handleSetWarpPitchShift;
};

/**
 * Merges AudioEngine final-feature `ActionHandler` maps for Command. Does **not** call `createHandler` here.
 */
export function getFinalFeatureHandlers(): FinalFeatureHandlersMap {
    return {
        openElasticEditor: handleOpenElasticEditor,
        closeElasticEditor: handleCloseElasticEditor,
        elasticSetSensitivity: handleElasticSetSensitivity,
        elasticSetTool: handleElasticSetTool,
        setWarpAlgorithm: handleSetWarpAlgorithm,
        setWarpPitchShift: handleSetWarpPitchShift,
        getLatencyReport: handleGetLatencyReport,
    };
}
