import {
    type AudioGraphApplyResult,
    type AudioGraphBackend,
    type AudioGraphCommandBatch,
} from '../../models/AudioGraphBackend';
import {
    type EngineLoopRegion,
    type EngineTransportMaps,
    type EngineTransportMapsApplied,
} from '../../models/EngineTransportPosition';

export type PreparedNativeLoopInput = Readonly<{
    maps: EngineTransportMaps;
    previousLoopRegion: EngineLoopRegion;
    engineIncarnation: string;
    sampleRate: number;
    batch: AudioGraphCommandBatch;
    beforeDispatch: () => 'eligible' | 'notApplicable';
}>;

export type PreparedNativeLoopResult =
    | Readonly<{ outcome: 'notApplicable' }>
    | Readonly<{ outcome: 'failed'; graph: AudioGraphApplyResult }>
    | Readonly<{
          outcome: 'applied';
          graph: Extract<AudioGraphApplyResult, { application: 'applied' }>;
          maps: EngineTransportMapsApplied;
      }>;

type PreparedInstaller = (input: PreparedNativeLoopInput) => Promise<PreparedNativeLoopResult>;

function hasPreparedInstaller(
    backend: AudioGraphBackend
): backend is AudioGraphBackend & { applyPreparedLoop: PreparedInstaller } {
    return 'applyPreparedLoop' in backend && typeof backend.applyPreparedLoop === 'function';
}

export function applyPreparedNativeLoop(
    backend: AudioGraphBackend,
    input: PreparedNativeLoopInput
): Promise<PreparedNativeLoopResult> {
    if (hasPreparedInstaller(backend)) {
        return backend.applyPreparedLoop(input);
    }
    return Promise.resolve({ outcome: 'notApplicable' });
}
