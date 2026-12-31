import { logger } from '#/infra/logger/appLogger';
import { runAllEffects } from '#/utils/runEffects';

import { type AudioPreviewIntent } from '../models/AudioPreviewIntent';

import { getAudioContext } from './engineAccess/getAudioContext';
import { readAudioEngine } from './engineAccess/readAudioEngine';
import { createBufferSource } from './scheduling/createBufferSource';

type PreviewSegment = {
    startTime: number;
    endTime: number;
    sourceOffset: number;
    playbackRate: number;
};

type PreviewSegments = readonly [PreviewSegment, ...PreviewSegment[]];

type PreviewSchedule = (input: {
    bufferDuration: number;
    sampleRate: number;
    currentTime: number;
    stop: () => void;
}) => { segments: PreviewSegments; dispose: () => void } | null;

type BufferPreviewInput = {
    buffer: AudioBuffer;
    onEnded: () => void;
    intent?: AudioPreviewIntent;
    gain?: number;
    destination?: AudioNode;
    route?: 'cue';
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

type PreviewSource = { node: AudioBufferSourceNode; started: boolean };
type PreviewSources = [PreviewSource, ...PreviewSource[]];

type PreviewGraph = {
    context: AudioContext;
    sources: PreviewSources;
    connectSource: (node: AudioBufferSourceNode) => void;
};

type SegmentPlayback = PreviewGraph & {
    segments: PreviewSegments;
    onEnded: () => void;
};

function startPreviewSegments({ context, sources, segments, connectSource, onEnded }: SegmentPlayback): void {
    const firstSource = sources[0];
    const firstSegment = segments[0];
    const programmed = [{ source: firstSource, segment: firstSegment }];
    // Playback rate is k-rate. Give each tempo step a source with a
    // constant rate so the boundary can fall on any frame of a quantum.
    firstSource.node.onended = null;
    let finalNode = firstSource.node;
    for (const segment of segments.slice(1)) {
        const node = createBufferSource();
        const source = { node, started: false };
        sources.push(source);
        connectSource(node);
        node.playbackRate.value = segment.playbackRate;
        programmed.push({ source, segment });
        finalNode = node;
    }
    firstSource.node.playbackRate.value = firstSegment.playbackRate;
    finalNode.onended = onEnded;
    if (context.currentTime >= firstSegment.startTime) {
        throw new Error('The scheduled audio preview missed its start time.');
    }
    for (const { source, segment } of programmed) {
        source.node.start(segment.startTime, segment.sourceOffset);
        source.started = true;
        source.node.stop(segment.endTime);
    }
}

type PreviewLifetime = {
    ended: boolean;
    startsAt?: number;
    /** The context-time spans the buffer sounds in, each with its own source offset and rate. */
    segments?: PreviewSegments;
    disposeSchedule?: () => void;
};

type PreviewPlayback = {
    graph: PreviewGraph;
    input: BufferPreviewInput;
    lifetime: PreviewLifetime;
    isCurrent: () => boolean;
    finish: (stopSource: boolean, notify?: boolean) => void;
    stop: () => void;
};

function startBufferPreview({ graph, input, lifetime, isCurrent, finish, stop }: PreviewPlayback): void {
    if (!isCurrent()) {
        finish(false);
        throw new Error('The audio preview gesture was superseded before playback.');
    }
    try {
        if (!input.schedule) {
            const source = graph.sources[0];
            const startsAt = graph.context.currentTime;
            lifetime.startsAt = startsAt;
            lifetime.segments = [
                { startTime: startsAt, endTime: startsAt + input.buffer.duration, sourceOffset: 0, playbackRate: 1 },
            ];
            source.node.start();
            source.started = true;
            return;
        }
        const schedule = input.schedule({
            bufferDuration: input.buffer.duration,
            sampleRate: graph.context.sampleRate,
            currentTime: graph.context.currentTime,
            stop,
        });
        if (schedule === null) {
            finish(false);
            return;
        }
        if (!isCurrent()) {
            schedule.dispose();
            return;
        }
        lifetime.disposeSchedule = schedule.dispose;
        lifetime.startsAt = schedule.segments[0].startTime;
        lifetime.segments = schedule.segments;
        startPreviewSegments({
            ...graph,
            segments: schedule.segments,
            onEnded: () => finish(false),
        });
    } catch (error) {
        finish(true, false);
        throw error;
    }
}

function validateGain(gain: number): void {
    if (!Number.isFinite(gain) || gain < 0 || gain > 1) {
        throw new RangeError('An audition gain must be finite and between zero and one.');
    }
}

function schedulePreviewGain(param: AudioParam, value: number, now: number, startsAt: number | undefined): void {
    param.cancelScheduledValues(now);
    if (startsAt === undefined || now < startsAt) {
        param.setValueAtTime(value, now);
        return;
    }
    param.setValueAtTime(param.value, now);
    param.setTargetAtTime(value, now, 0.005);
    param.setValueAtTime(value, now + 0.05);
}

function resolvePreviewDestination(input: BufferPreviewInput, intent: AudioPreviewIntent): AudioNode | null {
    if (input.route === 'cue') {
        return readAudioEngine().resolveCuePreview(intent);
    }
    return input.destination ?? readAudioEngine().auditionMainOutput;
}

/** A tempo step and each loop pass have their own span, so the position is read as played. */
function readPlayheadSeconds(context: AudioContext, lifetime: PreviewLifetime): number | null {
    if (lifetime.ended || lifetime.segments === undefined) {
        return null;
    }
    const now = context.currentTime;
    const span = lifetime.segments.find(({ startTime, endTime }) => now >= startTime && now < endTime);
    if (span === undefined) {
        return null;
    }
    return span.sourceOffset + (now - span.startTime) * span.playbackRate;
}

function validatePreviewInput(input: BufferPreviewInput): void {
    if (input.gain !== undefined) {
        validateGain(input.gain);
    }
}

type BufferPreview = {
    stop: () => void;
    setGain: (gain: number) => void;
    ready: Promise<void>;
    /** The seconds into the buffer now sounding, or null when nothing is. */
    playheadSeconds: () => number | null;
};

/** Play an exact held buffer under its admitting gesture, without entering the project cache. */
export function playAudioBufferPreview(input: BufferPreviewInput): BufferPreview | null {
    validatePreviewInput(input);
    const intent = input.intent ?? readAudioEngine().beginAudioPreviewIntent();
    if (!intent.isCurrent()) {
        return null;
    }
    const context = getAudioContext();
    const destination = resolvePreviewDestination(input, intent);
    if (destination === null) {
        intent.release();
        return null;
    }
    const { source, gain } = allocatePreviewNodes(context, input, intent);
    const sources: PreviewSources = [{ node: source, started: false }];
    const output = gain ?? destination;
    const lifetime: PreviewLifetime = { ended: false };
    const abort = () => finish(true);
    const connectSource = (node: AudioBufferSourceNode) => {
        node.buffer = input.buffer;
        node.connect(output);
    };
    const finish = (stopSource: boolean, notify = true) => {
        if (lifetime.ended) {
            return;
        }
        lifetime.ended = true;
        intent.signal.removeEventListener('abort', abort);
        runAllEffects([
            () => lifetime.disposeSchedule?.(),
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
    function isCurrent(): boolean {
        return !lifetime.ended && intent.isCurrent();
    }

    const graph = { context, sources, connectSource };
    const start = () => startBufferPreview({ graph, input, lifetime, isCurrent, finish, stop: abort });

    function wireOutput(destination: AudioNode): void {
        connectSource(source);
        gain?.connect(destination);
        source.onended = () => finish(false);
        intent.signal.addEventListener('abort', abort);
    }

    let ready: Promise<void>;
    try {
        wireOutput(destination);
        if (!intent.isCurrent()) {
            finish(false);
            return null;
        }
        if (intent.ready === undefined) {
            start();
            ready = Promise.resolve();
        } else {
            ready = intent.ready.then(start);
        }
    } catch (error) {
        finish(false, false);
        throw error;
    }
    void ready.catch((error: unknown) => {
        const wasCancelled = intent.signal.aborted;
        if (!lifetime.ended) {
            finish(false);
        }
        if (!wasCancelled) {
            logger.warn(new Error('Audio preview could not restore its listening output', { cause: error }));
        }
    });
    const setGain = (value: number) => {
        validateGain(value);
        if (!isCurrent() || gain === null) {
            return;
        }
        schedulePreviewGain(gain.gain, value, context.currentTime, lifetime.startsAt);
    };
    const playheadSeconds = () => readPlayheadSeconds(context, lifetime);
    return lifetime.ended ? null : { stop: () => finish(true), setGain, ready, playheadSeconds };
}
