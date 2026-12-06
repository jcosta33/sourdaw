import { logger } from '#/infra/logger/appLogger';
import { runAllEffects } from '#/utils/runEffects';

import { type AudioPreviewIntent } from '../models/AudioPreviewIntent';

import { audioEngine, getAudioContext } from './engineAccess/getAudioContext';
import { createBufferSource } from './scheduling/createBufferSource';

type PreviewSegment = {
    startTime: number;
    endTime: number;
    sourceOffset: number;
    playbackRate: number;
};

type PreviewSchedule = (input: {
    bufferDuration: number;
    sampleRate: number;
    currentTime: number;
    stop: () => void;
}) => { segments: readonly [PreviewSegment, ...PreviewSegment[]]; dispose: () => void } | null;

type BufferPreviewInput = {
    buffer: AudioBuffer;
    onEnded: () => void;
    intent?: AudioPreviewIntent;
    gain?: number;
    destination?: AudioNode;
    schedule?: PreviewSchedule;
};

function allocatePreviewNodes(context: AudioContext, input: BufferPreviewInput, intent: AudioPreviewIntent) {
    let source: AudioBufferSourceNode;
    try {
        source = createBufferSource();
    } catch (error) {
        intent.release();
        throw error;
    }
    let gain: GainNode | null;
    try {
        gain = input.gain === undefined ? null : context.createGain();
    } catch (error) {
        runAllEffects([() => source.disconnect(), () => intent.release()]);
        throw error;
    }
    if (gain !== null && input.gain !== undefined) {
        gain.gain.value = input.gain;
    }
    return { source, gain };
}

/** Play an exact held buffer under its admitting gesture, without entering the project cache. */
export function playAudioBufferPreview(input: BufferPreviewInput): { stop: () => void; ready: Promise<void> } | null {
    if (input.gain !== undefined && (!Number.isFinite(input.gain) || input.gain < 0 || input.gain > 1)) {
        throw new RangeError('An audition gain must be finite and between zero and one.');
    }
    const intent = input.intent ?? audioEngine.beginAudioPreviewIntent();
    if (!intent.isCurrent()) {
        return null;
    }
    const context = getAudioContext();
    const { source, gain } = allocatePreviewNodes(context, input, intent);
    const sources = [{ node: source, started: false }];
    const output = gain ?? input.destination ?? context.destination;
    let disposeSchedule: (() => void) | undefined;
    let ended = false;
    const abort = () => finish(true);
    const connectSource = (node: AudioBufferSourceNode) => {
        node.buffer = input.buffer;
        node.connect(output);
    };
    const finish = (stopSource: boolean, notify = true) => {
        if (ended) {
            return;
        }
        ended = true;
        intent.signal.removeEventListener('abort', abort);
        runAllEffects([
            () => disposeSchedule?.(),
            () => gain?.gain.setValueAtTime(0, context.currentTime),
            ...sources.map(({ node, started }) => () => {
                node.onended = null;
                runAllEffects([
                    () => {
                        if (stopSource && started) {
                            node.stop();
                        }
                    },
                    () => node.disconnect(),
                ]);
            }),
            () => gain?.disconnect(),
            () => intent.release(),
            () => {
                if (notify) {
                    input.onEnded();
                }
            },
        ]);
    };
    const start = () => {
        if (ended || !intent.isCurrent()) {
            finish(false);
            throw new Error('The audio preview gesture was superseded before playback.');
        }
        try {
            if (!input.schedule) {
                source.start();
                sources[0]!.started = true;
                return;
            }
            const schedule = input.schedule({
                bufferDuration: input.buffer.duration,
                sampleRate: context.sampleRate,
                currentTime: context.currentTime,
                stop: abort,
            });
            if (schedule === null) {
                finish(false);
                return;
            }
            if (ended || !intent.isCurrent()) {
                schedule.dispose();
                return;
            }
            disposeSchedule = schedule.dispose;
            // Playback rate is k-rate. Give each tempo step a source with a
            // constant rate so the boundary can fall on any frame of a quantum.
            source.onended = null;
            for (const segment of schedule.segments.slice(1)) {
                const node = createBufferSource();
                sources.push({ node, started: false });
                connectSource(node);
                node.playbackRate.value = segment.playbackRate;
            }
            source.playbackRate.value = schedule.segments[0].playbackRate;
            sources.at(-1)!.node.onended = () => finish(false);
            if (context.currentTime >= schedule.segments[0].startTime) {
                throw new Error('The scheduled audio preview missed its start time.');
            }
            schedule.segments.forEach(({ startTime, sourceOffset, endTime }, index) => {
                const scheduledSource = sources[index]!;
                scheduledSource.node.start(startTime, sourceOffset);
                scheduledSource.started = true;
                scheduledSource.node.stop(endTime);
            });
        } catch (error) {
            finish(true, false);
            throw error;
        }
    };
    try {
        connectSource(source);
        gain?.connect(input.destination ?? context.destination);
        source.onended = () => finish(false);
        intent.signal.addEventListener('abort', abort);
        if (!intent.isCurrent()) {
            finish(false);
            return null;
        }
        if (intent.ready === undefined) {
            start();
        }
    } catch (error) {
        finish(false, false);
        throw error;
    }
    const ready = intent.ready === undefined ? Promise.resolve() : intent.ready.then(start);
    void ready.catch((error: unknown) => {
        const wasCancelled = intent.signal.aborted;
        if (!ended) {
            finish(false);
        }
        if (!wasCancelled) {
            logger.warn(new Error('Audio preview could not restore its listening output', { cause: error }));
        }
    });
    return ended ? null : { stop: () => finish(true), ready };
}
