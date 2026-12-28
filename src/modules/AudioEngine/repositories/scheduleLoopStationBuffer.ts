import { runAllEffects } from '#/utils/runEffects';

import { ownLoopStationPlaybackPreviews } from './ownLoopStationPlaybackPreviews';

import type { AudioEngine } from '../models/AudioEngineState';

type ScheduleLoopStationBufferInput = {
    trackId: string;
    buffer: AudioBuffer;
    volume: number;
};

type PreviewOwner = ReturnType<typeof ownLoopStationPlaybackPreviews>;
type ScheduledSource = { source: AudioBufferSourceNode; frame: number };

// Leave time for the graph connection and start command to reach the rendering thread.
const LAUNCH_LEAD_SECONDS = 0.01;

type LoopStationEngine = Pick<AudioEngine, 'context' | 'getTrackStrip' | 'isAudioAvailable'>;

export function scheduleLoopStationBuffer(
    { trackId, buffer, volume }: ScheduleLoopStationBufferInput,
    audioEngine: LoopStationEngine
) {
    const context = audioEngine.context;
    const strip = requireLoopRoute(trackId, audioEngine);
    requirePlayableLoop(buffer, volume);

    const { sampleRate } = context;
    const { length: period, sampleRate: bufferRate } = buffer;
    const gain = context.createGain();
    gain.gain.value = volume;
    const sources = new Set<AudioBufferSourceNode>();
    let stopped = false;
    let current: ScheduledSource;
    const previews = ownLoopStationPlaybackPreviews();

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

    function scheduleSource(pcm: AudioBuffer, nextFrame: () => number): ScheduledSource {
        const launched = launchSource({
            context,
            gain,
            pcm,
            nextFrame,
            ended: (source) => runAllEffects([() => detachSource(sources, source), () => previews.ended(source)]),
        });
        sources.add(launched.source);
        return launched;
    }

    function isSounding(): boolean {
        return !stopped && context.state === 'running' && context.currentTime >= current.frame / sampleRate;
    }

    function replaceBuffer(pcm: AudioBuffer): void {
        if (!isSounding() || bufferRate !== sampleRate || pcm.sampleRate !== sampleRate || pcm.length !== period) {
            throw new Error('The replacement loop does not match an active playback clock and period.');
        }

        current = stageReplacement({
            pcm,
            startFrame,
            context,
            outgoing: current.source,
            previews,
            scheduleSource,
            detach: (source) => detachSource(sources, source),
        });
    }

    return {
        startFrame,
        sampleRate,
        isSounding,
        replaceBuffer,
        openOverdubPreview: (
            input: Omit<Parameters<PreviewOwner['open']>[0], 'context' | 'destination' | 'startFrame'>
        ) => previews.open({ ...input, context, destination: gain, startFrame }),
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
                previews.stop,
                () => gain.disconnect(),
            ]);
        },
    };
}

type LaunchSourceInput = {
    context: AudioContext;
    gain: GainNode;
    pcm: AudioBuffer;
    nextFrame: () => number;
    ended: (source: AudioBufferSourceNode) => void;
};

function launchSource({ context, gain, pcm, nextFrame, ended }: LaunchSourceInput): ScheduledSource {
    const source = context.createBufferSource();
    try {
        source.buffer = pcm;
        source.loop = true;
        source.onended = () => ended(source);
        source.connect(gain);
        const frame = nextFrame();
        source.start(frame / context.sampleRate, 0);
        return { source, frame };
    } catch (error) {
        source.onended = null;
        source.disconnect();
        throw error;
    }
}

type ReplacementInput = {
    pcm: AudioBuffer;
    startFrame: number;
    context: AudioContext;
    outgoing: AudioBufferSourceNode;
    previews: PreviewOwner;
    scheduleSource: (pcm: AudioBuffer, nextFrame: () => number) => ScheduledSource;
    detach: (source: AudioBufferSourceNode) => void;
};

function stageReplacement({
    pcm,
    startFrame,
    context,
    outgoing,
    previews,
    scheduleSource,
    detach,
}: ReplacementInput): ScheduledSource {
    let swapFrame: number | undefined;
    let replacement: ScheduledSource | undefined;
    try {
        replacement = scheduleSource(pcm, () => {
            const earliest = Math.ceil((context.currentTime + LAUNCH_LEAD_SECONDS) * context.sampleRate);
            const repeat = Math.max(1, Math.ceil((earliest - startFrame) / pcm.length));
            swapFrame = startFrame + repeat * pcm.length;
            // Mute the additive branch before arming the new source at the same boundary.
            previews.silenceAt(swapFrame);
            return swapFrame;
        });
        outgoing.stop(replacement.frame / context.sampleRate);
    } catch (error) {
        const frame = swapFrame;
        const failed = replacement?.source;
        runAllEffects([
            () => {
                if (frame !== undefined) {
                    previews.keepSoundingFrom(frame);
                }
            },
            () => failed?.stop(),
            () => {
                if (failed) {
                    detach(failed);
                }
            },
        ]);
        throw error;
    }
    previews.releaseOnEnd(outgoing);
    return replacement;
}

function requireLoopRoute(trackId: string, engine: LoopStationEngine) {
    const strip = engine.getTrackStrip(trackId);
    if (!strip || strip.nativeCarried || !engine.isAudioAvailable() || engine.context.state === 'closed') {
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
