// Arrangement/stores — public contract surface for cross-module store access.
// Re-exports only from files within this folder. See docs/architecture/03-typescript-module.md §3.3.

export { clipSelectionStore, defaultClipSelectionState } from './clipSelectionStore';
export type { ClipSelectionState, MarqueeSelection } from './clipSelectionStore';
export { deviceSelectionStore, defaultDeviceSelectionState } from './deviceSelectionStore';
export type { DeviceSelectionState } from './deviceSelectionStore';
export { findSectionAtBeat } from './findSectionAtBeat';
export { markerStore, defaultMarkerStoreState } from './markerStore';
export type { MarkerStoreState } from './markerStore';
export { readMusicalRange } from './readMusicalRange';
export { readMusicalRangeInputs } from './readMusicalRangeInputs';

export { scratchPadStore } from './scratchPadStore';
export type { ScratchPadStoreState } from './scratchPadStore';

export { getHeldClips } from './getHeldClips';
export { isValidTakePlacement } from './isValidTakePlacement';
export { isValidTakeRange } from './isValidTakeRange';
export { takeLaneStore } from './takeLaneStore';
export type { TakeLaneStoreState } from './takeLaneStore';

export {
    timelineViewStore,
    scrollTimeline,
    setScrollX,
    setAutoScroll,
    toggleAutoScroll,
    setScrollY,
    setTimelineViewportHeight,
    setTimelineViewportSize,
    setTimelineZoom,
} from './timelineViewStore';
export type { TimelineViewState } from './timelineViewStore';
export { timelineEditingStore, defaultTimelineEditingState } from './timelineEditingStore';
export type { TimelineEditingState, AutomationVisibility } from './timelineEditingStore';

export { activeRecordingRef } from './activeRecordingRef';
export type { RecordingMidiAdmission } from './activeRecordingRef';

export { trackStore, defaultTrackState } from './trackStore';
export { sanitizeTrackSnapshot } from './trackSnapshotDecode';
export type {
    TrackStoreState,
    Track,
    Device,
    DeviceStateChunk,
    DeviceStateValue,
    Clip,
    ClipKneadState,
    ClipKneadBlob,
} from './trackStore';
export { persistDeviceParam } from './persistDeviceParam';
export { clampDeviceParamWrite } from './clampDeviceParamWrite';
export { resolveEligibleDeviceWriteTarget } from './resolveEligibleDeviceWriteTarget';
export type { DeviceWriteTargetResolution } from './resolveEligibleDeviceWriteTarget';
export { resolveEligibleClipWriteTarget } from './resolveEligibleClipWriteTarget';
export type { ClipWriteTargetResolution } from './resolveEligibleClipWriteTarget';
export { updateClipInStore } from './updateClipInStore';
export { appendClipToTrack } from './appendClipToTrack';
export { appendTrack } from './appendTrack';
export { getTrackEligibility, shouldCreateLiveTrackStrip } from './trackEligibility';
export { isFrozenTrackRefusingRecording } from './frozenTrackRecording';

// Effective-audibility read model (mute ∪ solo): projects the authoritative live
// solo planner into a per-track audibility map the offline exporter consumes,
// closing the store-vs-engine solo split without duplicating the math (OE-4).
export { deriveEffectiveAudibility, hasActiveSolo } from './effectiveAudibility';
export { readSoloPadWithholding, readSoloWithheldPadTrackIds } from './readSoloWithheldPadTrackIds';
export type { EffectiveAudibility, EffectiveAudibilityInput } from './effectiveAudibility';
export { soloModeStore, defaultSoloModeState } from './soloModeStore';
export type { SoloModeState } from './soloModeStore';
export type { SendAuditionFeederPlan, SoloMode } from './effectiveAudibility';

export { adjustmentLayerStore, EFFECT_PRESETS, LAYER_COLORS } from './adjustmentLayer';
export type {
    AdjustmentEffectType,
    AdjustmentLayer,
    AdjustmentLayerState,
    AdjustmentParameter,
    AdjustmentRegion,
} from './adjustmentLayer';

export { vcaGroupStore, defaultVcaGroupState, deriveVcaMultiplier, findActiveVcaTrack } from './vcaGroupStore';
export type { VcaGroupState } from './vcaGroupStore';

export { grooveStore } from './grooveStore';
export type { GrooveState, GrooveTemplate } from './grooveStore';

export { gainEnvelopeStore, defaultGainEnvelopeStoreState } from './gainEnvelopeStore';
export type { GainEnvelopeStoreState, ClipGainEnvelope, GainEnvelopePoint } from './gainEnvelopeStore';
export { sampleGainEnvelopeSeries, getGainEnvelopeSeries, clipHasActiveGainEnvelope } from './gainEnvelopeStore';
export type { GainEnvelopeSeriesPoint } from './gainEnvelopeStore';

export {
    warpStateStore,
    defaultWarpStateStoreState,
    warpStates,
    getWarpState,
    getStoredWarpState,
    getAllWarpStates,
    setWarpState,
    setAllWarpStates,
    addWarpMarker,
    removeWarpState,
    hasNonDefaultWarpState,
    isDefaultWarpState,
    sanitizeClipWarpStates,
    __resetWarpStatesForTest,
} from './warpStates';
export type { WarpStateStoreState } from './warpStates';

export { mixerSnapshotProjectRevisionStore } from './mixerSnapshotProjectRevisionStore';
export { mixerSnapshotStore } from './mixerSnapshotStore';
export { isLosslessMixerSnapshotState } from './isLosslessMixerSnapshotState';

export { readDeviceParameterPreview, subscribeDeviceParameterPreview } from './deviceParameterGesturePreview';
