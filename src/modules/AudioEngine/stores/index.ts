// AudioEngine/stores — public contract surface for cross-module store access.
// Re-exports only from files within this folder. See docs/architecture/03-typescript-module.md §3.3.

export type { ExportedAudioBuffer } from './audioBufferCache';
export { audioBufferCache } from './audioBufferCache';

export type { AudioRecordingState } from './audioRecordingStore';
export { audioRecordingStore } from './audioRecordingStore';

export type { AdjustmentApplicationState } from './adjustmentApplicationStore';
export { adjustmentApplicationStore } from './adjustmentApplicationStore';

export type { EngineRtDiagnosticsState } from './engineRtDiagnosticsStore';
export { defaultEngineRtDiagnosticsState, engineRtDiagnosticsStore } from './engineRtDiagnosticsStore';

export type { NativeCarriedChainState } from './nativeCarriedChainStore';
export { nativeCarriedChainStore } from './nativeCarriedChainStore';

export type { NativeGraphAcceptanceState } from './nativeGraphAcceptanceStore';
export { nativeGraphAcceptanceStore } from './nativeGraphAcceptanceStore';

export type { NativeEngineRearmState } from './nativeEngineRearmStore';
export { defaultNativeEngineRearmState, nativeEngineRearmStore } from './nativeEngineRearmStore';

// elasticAudio + audioWarp stores moved to ElasticAudio (ADR 0011 W4).
export { nativeClapAuxReturnStatusStore, readNativeClapAuxReturnStatus } from './nativeClapAuxReturnStatusStore';
