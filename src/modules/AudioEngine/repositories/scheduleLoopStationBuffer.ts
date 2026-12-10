import { runAllEffects } from '#/utils/runEffects';

import { audioEngine } from './createWebAudioEngine';
import { ownLoopStationPlaybackPreviews } from './ownLoopStationPlaybackPreviews';

type ScheduleLoopStationBufferInput = {
    trackId: string;
    buffer: AudioBuffer;
    volume: number;
};

type PreviewOwner = ReturnType<typeof ownLoopStationPlaybackPreviews>;
type ScheduledSource = { source: AudioBufferSourceNode; frame: number };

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
    const isolatedOutputs = new Map<AudioBufferSourceNode, GainNode>();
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

    function detach(source: AudioBufferSourceNode): void {
        const output = isolatedOutputs.get(source);
        isolatedOutputs.delete(source);
        runAllEffects([() => detachSource(sources, source), () => output?.disconnect()]);
    }

    function scheduleSource(pcm: AudioBuffer, nextFrame: () => number, output = gain): ScheduledSource {
        const launched = launchSource({
            context,
            gain: output,
            pcm,
            nextFrame,
            ended: (source) => runAllEffects([() => detach(source), () => previews.ended(source)]),
        });
        sources.add(launched.source);
        if (output !== gain) {
            isolatedOutputs.set(launched.source, output);
        }
        return launched;
    }

    function isSounding(): boolean {
        return !stopped && context.state === 'running' && context.currentTime >= current.frame / sampleRate;
    }

    function requireReplacement(pcm: AudioBuffer): void {
        if (!isSounding() || bufferRate !== sampleRate || pcm.sampleRate !== sampleRate || pcm.length !== period) {
            throw new Error('The replacement loop does not match an active playback clock and period.');
        }
    }

    function nextWrapFrame(): number {
        const repeats = Math.max(1, Math.ceil((frameWithLead() - startFrame) / period));
        return startFrame + repeats * period;
    }

    function replaceBuffer(pcm: AudioBuffer): void {
        requireReplacement(pcm);
        current = stageReplacement({
            pcm,
            context,
            outgoing: current.source,
            previews,
            scheduleSource,
            detach,
            nextWrapFrame,
        });
    }

    /** Start the new source silently on the incumbent phase, without retiring the audible voice. */
    function prepareBufferReplacement(pcm: AudioBuffer) {
        requireReplacement(pcm);
        const outgoing = current;
        const output = context.createGain();
        output.gain.value = 0;
        let candidate: ScheduledSource;
        try {
            output.connect(gain);
            candidate = scheduleSource(pcm, nextWrapFrame, output);
        } catch (error) {
            output.disconnect();
            throw error;
        }
        let pending = true;
        function cancel(): void {
            if (!pending) {
                return;
            }
            pending = false;
            if (sources.has(candidate.source)) {
                runAllEffects([() => candidate.source.stop(), () => detach(candidate.source)]);
            }
        }
        function commit(): void {
            if (!pending || stopped || current !== outgoing) {
                cancel();
                throw new Error('The scheduled replacement no longer owns this loop.');
            }
            const seam = Math.max(candidate.frame, nextWrapFrame());
            const when = seam / sampleRate;
            try {
                previews.silenceAt(seam);
                output.gain.setValueAtTime(1, when);
                outgoing.source.stop(when);
            } catch (error) {
                runAllEffects([() => previews.keepSoundingFrom(seam), cancel]);
                throw error;
            }
            pending = false;
            previews.releaseOnEnd(outgoing.source);
            current = { source: candidate.source, frame: seam };
        }
        return { commit, cancel };
    }

    return {
        startFrame,
        sampleRate,
        isSounding,
        replaceBuffer,
        prepareBufferReplacement,
        openOverdubPreview: (
            input: Omit<Parameters<PreviewOwner['open']>[0], 'context' | 'destination' | 'startFrame'>
        ) => previews.open({ ...input, context, destination: gain, startFrame }),
        stop: () => {
            if (stopped) {
                return;
            }
            stopped = true;
            runAllEffects([
                ...Array.from(sources, (source) => () => runAllEffects([() => source.stop(), () => detach(source)])),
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
    context: AudioContext;
    nextWrapFrame: () => number;
    outgoing: AudioBufferSourceNode;
    previews: PreviewOwner;
    scheduleSource: (pcm: AudioBuffer, nextFrame: () => number) => ScheduledSource;
    detach: (source: AudioBufferSourceNode) => void;
};

function stageReplacement({
    pcm,
    context,
    outgoing,
    previews,
    scheduleSource,
    detach,
    nextWrapFrame,
}: ReplacementInput): ScheduledSource {
    let swapFrame: number | undefined;
    let replacement: ScheduledSource | undefined;
    try {
        replacement = scheduleSource(pcm, () => {
            swapFrame = nextWrapFrame();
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
