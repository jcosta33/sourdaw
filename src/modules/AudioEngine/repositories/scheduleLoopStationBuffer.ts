import { runAllEffects } from '#/utils/runEffects';

import { audioEngine } from './createWebAudioEngine';

type ScheduleLoopStationBufferInput = {
    trackId: string;
    buffer: AudioBuffer;
    volume: number;
};

// Leave time for the graph connection and start command to reach the rendering thread.
const LAUNCH_LEAD_SECONDS = 0.01;

export function scheduleLoopStationBuffer({ trackId, buffer, volume }: ScheduleLoopStationBufferInput) {
    const context = audioEngine.context;
    const strip = requireLoopRoute(trackId, context);
    requirePlayableLoop(buffer, volume);

    const { sampleRate } = context;
    const { length: period, sampleRate: bufferRate } = buffer;
    const gain = context.createGain();
    gain.gain.value = volume;
    const sources = new Set<AudioBufferSourceNode>();
    let stopped = false;
    let current: { source: AudioBufferSourceNode; frame: number };

    try {
        current = scheduleSource(buffer, () => {
            gain.connect(strip.gainNode);
            return frameWithLead();
        });
    } catch (error) {
        gain.disconnect();
        throw error;
    }
    const startFrame = current.frame;

    function frameWithLead(): number {
        return Math.ceil((context.currentTime + LAUNCH_LEAD_SECONDS) * sampleRate);
    }

    function scheduleSource(pcm: AudioBuffer, nextFrame: () => number) {
        const source = context.createBufferSource();
        try {
            source.buffer = pcm;
            source.loop = true;
            source.onended = () => detachSource(sources, source);
            source.connect(gain);
            const frame = nextFrame();
            source.start(frame / sampleRate, 0);
            sources.add(source);
            return { source, frame };
        } catch (error) {
            detachSource(sources, source);
            throw error;
        }
    }

    function isSounding(): boolean {
        return !stopped && context.state === 'running' && context.currentTime >= current.frame / sampleRate;
    }

    function replaceBuffer(pcm: AudioBuffer): void {
        if (!isSounding() || bufferRate !== sampleRate || pcm.sampleRate !== sampleRate || pcm.length !== period) {
            throw new Error('The replacement loop does not match an active playback clock and period.');
        }

        const replacement = scheduleSource(pcm, () => {
            const earliest = frameWithLead();
            const repeat = Math.max(1, Math.ceil((earliest - startFrame) / period));
            return startFrame + repeat * period;
        });
        try {
            current.source.stop(replacement.frame / sampleRate);
        } catch (error) {
            runAllEffects([() => replacement.source.stop(), () => detachSource(sources, replacement.source)]);
            throw error;
        }
        current = replacement;
    }

    return {
        startFrame,
        sampleRate,
        isSounding,
        replaceBuffer,
        stop: () => {
            if (stopped) {
                return;
            }
            stopped = true;
            runAllEffects([
                ...Array.from(
                    sources,
                    (source) => () => runAllEffects([() => source.stop(), () => detachSource(sources, source)])
                ),
                () => gain.disconnect(),
            ]);
        },
    };
}

function requireLoopRoute(trackId: string, context: AudioContext) {
    const strip = audioEngine.getTrackStrip(trackId);
    if (!strip || strip.nativeCarried || !audioEngine.isAudioAvailable() || context.state === 'closed') {
        throw new Error('The track has no available Web Audio playback route.');
    }
    return strip;
}

function requirePlayableLoop(buffer: AudioBuffer, volume: number): void {
    if (buffer.length === 0 || !Number.isFinite(volume) || volume < 0 || volume > 1) {
        throw new Error('The loop has no playable audio or has an invalid level.');
    }
}

function detachSource(sources: Set<AudioBufferSourceNode>, source: AudioBufferSourceNode): void {
    sources.delete(source);
    source.onended = null;
    source.disconnect();
}
