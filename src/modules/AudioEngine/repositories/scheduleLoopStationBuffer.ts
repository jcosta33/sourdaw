import { runAllEffects } from '#/utils/runEffects';

import { ownLoopStationPlaybackPreviews } from './ownLoopStationPlaybackPreviews';

import type { AudioEngine } from '../models/AudioEngineState';

type ScheduleLoopStationBufferInput = {
    trackId: string;
    buffer: AudioBuffer;
    volume: number;
    anchorFrame?: number;
};

type PreviewOwner = ReturnType<typeof ownLoopStationPlaybackPreviews>;
type LaunchPlan = { frame: number; offsetSeconds: number };
type ScheduledSource = { source: AudioBufferSourceNode; frame: number };

// Headroom past baseLatency for graph connection and start command dispatch to the render thread.
const LAUNCH_LEAD_SECONDS = 0.01;

type LoopStationEngine = Pick<AudioEngine, 'context' | 'getTrackStrip' | 'isAudioAvailable'>;

export function scheduleLoopStationBuffer(
    { trackId, buffer, volume, anchorFrame }: ScheduleLoopStationBufferInput,
    audioEngine: LoopStationEngine
) {
    const context = audioEngine.context;
    const strip = requireLoopRoute(trackId, audioEngine);
    requirePlayableLoop(buffer, volume, anchorFrame);

    const { sampleRate } = context;
    const { length: period, sampleRate: bufferRate } = buffer;
    const gain = context.createGain();
    gain.gain.value = volume;
    const previews = ownLoopStationPlaybackPreviews();
    const sources = ownScheduledLoopSources(context, gain, previews);
    let current = sources.startFirstSource(buffer, strip.gainNode, () =>
        planAnchoredLaunch({ earliestFrame: frameWithLead(), anchorFrame, period, sampleRate, bufferRate })
    );
    const startFrame = anchorFrame ?? current.frame;

    function frameWithLead(): number {
        // Exclude outputLatency: it sits downstream of the render clock.
        const leadSeconds = readContextBaseLatency(context) + LAUNCH_LEAD_SECONDS;
        return Math.ceil((context.currentTime + leadSeconds) * sampleRate);
    }

    function isSounding(): boolean {
        return !sources.isStopped() && context.state === 'running' && context.currentTime >= current.frame / sampleRate;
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
            scheduleSource: sources.scheduleSource,
            detach: sources.detach,
            nextWrapFrame,
        });
    }

    function prepareBufferReplacement(pcm: AudioBuffer) {
        requireReplacement(pcm);
        const outgoing = current;
        const pending = stageMutedReplacement({
            pcm,
            context,
            gain,
            outgoing: outgoing.source,
            previews,
            scheduleSource: sources.scheduleSource,
            cancelSource: sources.cancelSource,
            nextWrapFrame,
        });
        return {
            cancel: pending.cancel,
            commit: () => {
                current = pending.commit(!sources.isStopped() && current === outgoing);
            },
        };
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
        stop: sources.stop,
    };
}

type AnchoredLaunchInput = {
    earliestFrame: number;
    anchorFrame: number | undefined;
    period: number;
    sampleRate: number;
    bufferRate: number;
};

function planAnchoredLaunch({
    earliestFrame,
    anchorFrame,
    period,
    sampleRate,
    bufferRate,
}: AnchoredLaunchInput): LaunchPlan {
    if (anchorFrame === undefined) {
        return { frame: earliestFrame, offsetSeconds: 0 };
    }
    if (anchorFrame >= earliestFrame) {
        return { frame: anchorFrame, offsetSeconds: 0 };
    }
    const elapsedFrames = earliestFrame - anchorFrame;
    if (bufferRate === sampleRate) {
        return { frame: earliestFrame, offsetSeconds: (elapsedFrames % period) / sampleRate };
    }
    return { frame: earliestFrame, offsetSeconds: (elapsedFrames / sampleRate) % (period / bufferRate) };
}

function ownScheduledLoopSources(context: AudioContext, gain: GainNode, previews: PreviewOwner) {
    const sources = new Set<AudioBufferSourceNode>();
    const isolatedOutputs = new Map<AudioBufferSourceNode, GainNode>();
    let stopped = false;

    function isStopped(): boolean {
        return stopped;
    }

    function detach(source: AudioBufferSourceNode): void {
        const output = isolatedOutputs.get(source);
        isolatedOutputs.delete(source);
        runAllEffects([() => detachSource(sources, source), () => output?.disconnect()]);
    }

    function scheduleSource(pcm: AudioBuffer, nextLaunch: () => LaunchPlan, output = gain): ScheduledSource {
        const launched = launchSource({
            context,
            gain: output,
            pcm,
            nextLaunch,
            ended: (source) => runAllEffects([() => detach(source), () => previews.ended(source)]),
        });
        sources.add(launched.source);
        if (output !== gain) {
            isolatedOutputs.set(launched.source, output);
        }
        return launched;
    }

    function startFirstSource(pcm: AudioBuffer, destination: AudioNode, nextLaunch: () => LaunchPlan): ScheduledSource {
        try {
            return scheduleSource(pcm, () => {
                gain.connect(destination);
                return nextLaunch();
            });
        } catch (error) {
            gain.disconnect();
            throw error;
        }
    }

    function stopSource(source: AudioBufferSourceNode): void {
        runAllEffects([() => source.stop(), () => detach(source)]);
    }

    function cancelSource(source: AudioBufferSourceNode): void {
        if (sources.has(source)) {
            stopSource(source);
        }
    }

    function stop(): void {
        if (stopped) {
            return;
        }
        stopped = true;
        runAllEffects([
            ...Array.from(sources, (source) => () => stopSource(source)),
            previews.stop,
            () => gain.disconnect(),
        ]);
    }

    return { startFirstSource, scheduleSource, detach, cancelSource, isStopped, stop };
}

type MutedReplacementInput = {
    pcm: AudioBuffer;
    context: AudioContext;
    gain: GainNode;
    outgoing: AudioBufferSourceNode;
    previews: PreviewOwner;
    scheduleSource: (pcm: AudioBuffer, nextLaunch: () => LaunchPlan, output: GainNode) => ScheduledSource;
    cancelSource: (source: AudioBufferSourceNode) => void;
    nextWrapFrame: () => number;
};

/** Start the new source silently on the incumbent phase, without retiring the audible voice. */
function stageMutedReplacement({
    pcm,
    context,
    gain,
    outgoing,
    previews,
    scheduleSource,
    cancelSource,
    nextWrapFrame,
}: MutedReplacementInput) {
    const { sampleRate } = context;
    const output = context.createGain();
    output.gain.value = 0;
    let candidate: ScheduledSource;
    try {
        output.connect(gain);
        candidate = scheduleSource(pcm, () => ({ frame: nextWrapFrame(), offsetSeconds: 0 }), output);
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
        cancelSource(candidate.source);
    }
    function commit(ownsOutgoing: boolean): ScheduledSource {
        if (!pending || !ownsOutgoing) {
            cancel();
            throw new Error('The scheduled replacement no longer owns this loop.');
        }
        const seam = Math.max(candidate.frame, nextWrapFrame());
        const when = seam / sampleRate;
        try {
            previews.silenceAt(seam);
            output.gain.setValueAtTime(1, when);
            outgoing.stop(when);
        } catch (error) {
            runAllEffects([() => previews.keepSoundingFrom(seam), cancel]);
            throw error;
        }
        pending = false;
        previews.releaseOnEnd(outgoing);
        return { source: candidate.source, frame: seam };
    }
    return { commit, cancel };
}

type LaunchSourceInput = {
    context: AudioContext;
    gain: GainNode;
    pcm: AudioBuffer;
    nextLaunch: () => LaunchPlan;
    ended: (source: AudioBufferSourceNode) => void;
};

function launchSource({ context, gain, pcm, nextLaunch, ended }: LaunchSourceInput): ScheduledSource {
    const source = context.createBufferSource();
    try {
        source.buffer = pcm;
        source.loop = true;
        source.onended = () => ended(source);
        source.connect(gain);
        const { frame, offsetSeconds } = nextLaunch();
        source.start(frame / context.sampleRate, offsetSeconds);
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
    scheduleSource: (pcm: AudioBuffer, nextLaunch: () => LaunchPlan) => ScheduledSource;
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
            return { frame: swapFrame, offsetSeconds: 0 };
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

function readContextBaseLatency(context: Pick<AudioContext, 'baseLatency'>): number {
    const { baseLatency } = context;
    return typeof baseLatency === 'number' && Number.isFinite(baseLatency) && baseLatency > 0 ? baseLatency : 0;
}

function requireLoopRoute(trackId: string, engine: LoopStationEngine) {
    const strip = engine.getTrackStrip(trackId);
    if (!strip || strip.nativeCarried || !engine.isAudioAvailable() || engine.context.state === 'closed') {
        throw new Error('The track has no available Web Audio playback route.');
    }
    return strip;
}

function requirePlayableLoop(buffer: AudioBuffer, volume: number, anchorFrame?: number): void {
    if (buffer.length === 0 || !Number.isFinite(volume) || volume < 0 || volume > 1) {
        throw new Error('The loop has no playable audio or has an invalid level.');
    }
    if (anchorFrame !== undefined && (!Number.isSafeInteger(anchorFrame) || anchorFrame < 0)) {
        throw new Error('The loop anchor frame must be a non-negative safe integer.');
    }
}

function detachSource(sources: Set<AudioBufferSourceNode>, source: AudioBufferSourceNode): void {
    sources.delete(source);
    source.onended = null;
    source.disconnect();
}
