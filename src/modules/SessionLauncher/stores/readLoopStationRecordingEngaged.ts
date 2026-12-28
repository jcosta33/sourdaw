import { loopStationStore, type LoopSlotState } from './loopStationStore';

const recordingEngagedBySlotState: Record<LoopSlotState, boolean> = {
    empty: false,
    waiting: true,
    queuedRecord: true,
    recording: true,
    queuedFinish: true,
    finishing: true,
    ready: false,
    playing: false,
    overdubbing: true,
    stopped: false,
};

/**
 * True while any Loop Station slot has a recording queued, running or closing, overdubs included.
 * A playhead seek during a quantized first pass discards the take.
 */
export function readLoopStationRecordingEngaged(): boolean {
    return loopStationStore.value?.slots.some((slot) => recordingEngagedBySlotState[slot.state]) ?? false;
}
