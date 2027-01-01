import { loopStationStore } from './loopStationStore';
import { readLoopStationRecordingEngaged } from './readLoopStationRecordingEngaged';

export function readLoopStationNativeLoopBusy(): boolean {
    const station = loopStationStore.value;
    return (
        Boolean(station?.armed && station.syncToTransport) ||
        readLoopStationRecordingEngaged() ||
        (station?.slots.some((slot) => slot.state === 'playing') ?? false)
    );
}
