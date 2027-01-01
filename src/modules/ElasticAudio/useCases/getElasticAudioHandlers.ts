import { handleCloseElasticEditor } from '../handlers/handleCloseElasticEditor';
import { handleElasticSetSensitivity } from '../handlers/handleElasticSetSensitivity';
import { handleElasticSetTool } from '../handlers/handleElasticSetTool';
import { handleOpenElasticEditor } from '../handlers/handleOpenElasticEditor';
import { handleSetWarpAlgorithm } from '../handlers/handleSetWarpAlgorithm';
import { handleSetWarpPitchShift } from '../handlers/handleSetWarpPitchShift';

export function getElasticAudioHandlers() {
    return {
        openElasticEditor: handleOpenElasticEditor,
        closeElasticEditor: handleCloseElasticEditor,
        elasticSetSensitivity: handleElasticSetSensitivity,
        elasticSetTool: handleElasticSetTool,
        setWarpAlgorithm: handleSetWarpAlgorithm,
        setWarpPitchShift: handleSetWarpPitchShift,
    };
}
