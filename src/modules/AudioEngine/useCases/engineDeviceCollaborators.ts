import { getFaustModuleLatencyMs, setPluginBypass, setPluginParameter } from '#/modules/PluginHost/useCases';

import { type BuiltinDeviceNodeFactory, type EngineUseCaseCollaborators } from '../models/EngineDeviceCollaborators';

import { captureDeviceParameterRuntimeWriteReceipt } from './deviceControls/captureDeviceParameterRuntimeWriteReceipt';
import { applyParams } from './deviceResolvers/applyParams';
import { createBuiltinDeviceNode } from './deviceResolvers/createBuiltinDeviceNode';
import { createFaustDeviceNode } from './deviceResolvers/createFaustDeviceNode';
import { tryRefreshRouteDelays } from './engineAccess/tryRefreshRouteDelays';
import { clearReportedLatency } from './latencyCompensation/compensation/clearReportedLatency';
import { reportLatency } from './latencyCompensation/compensation/reportLatency';

/** The use cases the live graph builds devices and reports through; `engine/` may not import them itself. */
export const engineDeviceCollaborators: BuiltinDeviceNodeFactory & EngineUseCaseCollaborators = {
    createBuiltinDeviceNode,
    applyParams,
    captureParameterWriteReceipt: captureDeviceParameterRuntimeWriteReceipt,
    createFaustDeviceNode,
    getFaustModuleLatencyMs: (deviceType) => getFaustModuleLatencyMs(deviceType),
    setHostedPluginParameter: (input) => setPluginParameter(input),
    setHostedPluginBypass: (input) => setPluginBypass(input),
    reportLatency: (deviceId, latencyMs) => {
        reportLatency(deviceId, latencyMs);
        tryRefreshRouteDelays();
    },
    clearReportedLatency: (deviceId) => {
        clearReportedLatency(deviceId);
        tryRefreshRouteDelays();
    },
};
