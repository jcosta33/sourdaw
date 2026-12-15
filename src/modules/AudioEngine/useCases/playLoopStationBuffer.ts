import { scheduleLoopStationBuffer } from '../repositories/scheduleLoopStationBuffer';

import { readAudioEngine } from './engineAccess/readAudioEngine';
import { resumeEngine } from './engineAccess/resumeEngine';

/** Schedule a free-running loop on its owning track and return its exact stop handle. */
export function playLoopStationBuffer(input: Parameters<typeof scheduleLoopStationBuffer>[0]) {
    const playback = scheduleLoopStationBuffer(input, readAudioEngine());
    const ready = resumeEngine().catch((error: unknown) => {
        playback.stop();
        throw error;
    });
    return { ...playback, ready };
}
