/**
 * AudioEngineState — the engine's type-only state and contract surface.
 *
 * The declarations are owned by responsibility: status and diagnostics, the
 * loaded device's controller and control ports, the mixer strip records, and
 * the engine contract itself. Consumers keep importing from this path.
 */

export type {
    AudioEngineState,
    AudioEngineDropoutStats,
    AudioEngineHealth,
    AudioEnginePlaybackStats,
    AudioEngineDeviceReadinessDiagnostics,
    AudioDeviceWaitResult,
    AudioProcessorLifecycleState,
    AudioEngineDiagnostics,
} from './audioEngineState/AudioEngineStatus';

export type {
    DeviceController,
    BuiltinDeviceNode,
    ToasterDeviceControls,
    MidiFxNode,
} from './audioEngineState/AudioDeviceNode';

export type { TrackChannelStrip, BusStrip, SendNode, TrackSoloGateOptions } from './audioEngineState/AudioGraphStrip';

export type {
    ControlRoomMonitoring,
    AudioEngine,
    AdjustmentLayerTickInput,
} from './audioEngineState/AudioEngineContract';
