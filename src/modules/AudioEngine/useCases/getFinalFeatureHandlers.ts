import { handleGetLatencyReport } from '../handlers/finalFeature/handleGetLatencyReport';

export type FinalFeatureHandlersMap = {
    getLatencyReport: typeof handleGetLatencyReport;
};

export function getFinalFeatureHandlers(): FinalFeatureHandlersMap {
    return { getLatencyReport: handleGetLatencyReport };
}
