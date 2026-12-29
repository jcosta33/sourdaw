// Re-exports only local event types.

export type { TrackRemovedPayload } from './TrackRemovedEvent';
export type { FreezeStateChangedPayload } from './FreezeStateChangedEvent';
export type { TrackSelectionChangedPayload } from './TrackSelectionChangedEvent';
export type {
    ClipAutomationLaneActionSnapshot,
    GeneratedMidiStateGuard,
    MidiClipGlueActionSnapshot,
    ScratchPadSectionSnapshot,
    StemImportTrackSnapshot,
} from './arrangementClipSnapshots';
export type {
    ClipAutomationLaneSnapshot,
    ClipSatelliteEntrySnapshot,
    ClipSplitActionSnapshot,
    ClipStateSnapshot,
    RetiredTakeLaneSnapshot,
    TakeSnapshot,
} from './arrangementClipStateSnapshots';
export type { DeviceStateChunkSnapshot } from './arrangementDeviceStateSnapshots';
