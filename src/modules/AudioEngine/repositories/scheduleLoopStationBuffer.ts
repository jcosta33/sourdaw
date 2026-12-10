import { runAllEffects } from '#/utils/runEffects';

import type { AudioEngine } from '../models/AudioEngineState';

type ScheduleLoopStationBufferInput = {
    trackId: string;
    buffer: AudioBuffer;
    volume: number;
};

// Leave time for the graph connection and start command to reach the rendering thread.
const LAUNCH_LEAD_SECONDS = 0.01;

type LoopStationEngine = Pick<AudioEngine, 'context' | 'getTrackStrip' | 'isAudioAvailable'>;

export function scheduleLoopStationBuffer(
    { trackId, buffer, volume }: ScheduleLoopStationBufferInput,
    audioEngine: LoopStationEngine
) {
    const context = audioEngine.context;
    const strip = audioEngine.getTrackStrip(trackId);
    if (!strip || strip.nativeCarried || !audioEngine.isAudioAvailable() || context.state === 'closed') {
        throw new Error('The track has no available Web Audio playback route.');
    }
    if (buffer.length === 0 || !Number.isFinite(volume) || volume < 0 || volume > 1) {
        throw new Error('The loop has no playable audio or has an invalid level.');
    }

    const source = context.createBufferSource();
    const gain = context.createGain();
    source.buffer = buffer;
    source.loop = true;
    gain.gain.value = volume;

    function detach(): void {
        runAllEffects([() => source.disconnect(), () => gain.disconnect()]);
    }
    let stopped = false;
    try {
        source.connect(gain);
        gain.connect(strip.gainNode);
        const startFrame = Math.ceil((context.currentTime + LAUNCH_LEAD_SECONDS) * context.sampleRate);
        source.start(startFrame / context.sampleRate, 0);
        return {
            startFrame,
            sampleRate: context.sampleRate,
            stop: () => {
                if (stopped) {
                    return;
                }
                stopped = true;
                runAllEffects([() => source.stop(), detach]);
            },
        };
    } catch (error) {
        detach();
        throw error;
    }
}
