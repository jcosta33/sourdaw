import { describeOutputFigures, type OutputFigures } from './describeOutputFigures';
import { getEngineDiagnostics } from './getEngineDiagnostics';
import { getEngineState } from './getEngineState';
import { readNativeEngineStatus } from './readNativeEngineStatus';
import { readNativeOutputLatency } from './readNativeOutputLatency';

/** The audible engine's figures as they stand now. */
export function readOutputFigures(): OutputFigures {
    return describeOutputFigures({
        native: readNativeOutputLatency(),
        nativeStatus: readNativeEngineStatus(),
        engineInfo: getEngineState(),
        latencyProfile: getEngineDiagnostics().context.latencyProfile,
    });
}
