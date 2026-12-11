import { RECORDING_RING_CONTROL_INTS } from '#/infra/audioWorklet/recordingRingLayout';
import { runAllEffects } from '#/utils/runEffects';

import { loopStationOverdubProcessorUrl } from '../engine/workletProcessorUrls';
import {
    createOverdubPages,
    openOverdubPages,
    overdubControl,
    overdubPosition,
} from '../models/LoopStationOverdubPages';
import { readRecordingPublication } from '../models/RecordingRingProtocol';

import type { OverdubCaptureRing, OverdubPreviewInit, OverdubPreviewReply } from '../models/LoopStationOverdubPages';

const workletLoads = new WeakMap<AudioContext, Promise<void>>();
const PREVIEW_START_TIMEOUT_MS = 5_000;

type PreviewInput = {
    context: AudioContext;
    destination: GainNode;
    startFrame: number;
    snapshot: AudioBuffer;
    playbackDelay: number;
    feedback: number;
    fadeFrames: number;
    onFailure: (reason: string) => void;
};

type PreviewBranch = {
    node: AudioWorkletNode;
    gate: GainNode;
    worker: Worker;
    views: ReturnType<typeof openOverdubPages>;
};

export function createLoopStationOverdubPreview(input: PreviewInput) {
    const { context, onFailure } = input;
    let branch: PreviewBranch | undefined;
    let captureControl: Int32Array | undefined;
    let disposed = false;
    let compensation: number | undefined;
    let quantum = 0;
    const readiness = Promise.withResolvers<void>();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let previewUnavailable = false;

    function prepare(capture: OverdubCaptureRing): Promise<void> {
        captureControl = new Int32Array(capture.sab, 0, RECORDING_RING_CONTROL_INTS);
        compensation = Math.round((input.playbackDelay + (capture.inputLatencySeconds ?? 0)) * context.sampleRate);
        if (!Number.isSafeInteger(compensation) || compensation < 0) {
            fallback('Live overdub did not receive a valid audio latency.');
            return readiness.promise;
        }
        deadline = setTimeout(
            () => fallback('The live overdub worker or audio output did not start.'),
            PREVIEW_START_TIMEOUT_MS
        );
        void prepareBranch(capture, compensation).catch((error: unknown) => {
            if (!disposed && !previewUnavailable) {
                fallback(error instanceof Error ? error.message : 'Could not prepare the live overdub audio path.');
            }
        });
        return readiness.promise;
    }

    async function prepareBranch(capture: OverdubCaptureRing, compensationFrames: number): Promise<void> {
        await loadWorklet(context);
        if (!disposed && !previewUnavailable) {
            branch = openPreviewBranch(input, capture, compensationFrames, onReply);
        }
    }

    function onReply(reply: OverdubPreviewReply): void {
        if (!branch || disposed) {
            return;
        }
        quantum = Atomics.load(branch.views.control, overdubControl.quantum);
        if (reply.type === 'ready') {
            clearTimeout(deadline);
            readiness.resolve();
            return;
        }
        fallback(describePreviewFailure(reply));
    }

    function fallback(reason: string): void {
        previewUnavailable = true;
        // The terminal recorder owns failures from the shared producer.
        const captureFailed = captureControl && readRecordingPublication(captureControl).status === 'protocol-error';
        retireBranch();
        if (!captureFailed) {
            onFailure(reason);
        }
    }

    function retireBranch(): void {
        const current = branch;
        branch = undefined;
        captureControl = undefined;
        clearTimeout(deadline);
        readiness.resolve();
        if (!current) {
            return;
        }
        releasePreviewBranch(current);
    }

    return {
        prepare,
        finish: () => publishFinish(context, branch, quantum, compensation),
        silenceAt: (frame: number) => branch?.gate.gain.setValueAtTime(0, frame / context.sampleRate),
        keepSoundingFrom: (frame: number) => branch?.gate.gain.cancelScheduledValues(frame / context.sampleRate),
        dispose: () => {
            disposed = true;
            retireBranch();
        },
    };
}

function releasePreviewBranch(current: PreviewBranch): void {
    const { node, gate, worker, views } = current;
    Atomics.store(views.control, overdubControl.retired, 1);
    node.onprocessorerror = null;
    worker.onmessage = null;
    worker.onerror = null;
    runAllEffects([() => worker.terminate(), () => node.disconnect(), () => gate.disconnect()]);
}

function publishFinish(
    context: AudioContext,
    branch: PreviewBranch | undefined,
    quantum: number,
    compensation: number | undefined
): number | undefined {
    if (compensation === undefined) {
        return undefined;
    }
    // The audio thread may already be rendering the quantum beginning at currentTime.
    const cutoff = Math.round(context.currentTime * context.sampleRate) + 2 * quantum;
    if (branch) {
        branch.views.positions[overdubPosition.finish] = cutoff;
        Atomics.store(branch.views.control, overdubControl.finished, 1);
    }
    return cutoff + compensation;
}

function describePreviewFailure(reply: Exclude<OverdubPreviewReply, { type: 'ready' }>): string {
    if (reply.type === 'unavailable') {
        return `This loop has ${reply.frameBudget} frames for live overdub processing and needs ${reply.reserve}.`;
    }
    if (reply.type === 'missed') {
        return `Live overdub missed frame ${reply.frame}; PCM was prepared through frame ${reply.publishedThrough}.`;
    }
    return reply.reason;
}

function openPreviewBranch(
    input: PreviewInput,
    capture: OverdubCaptureRing,
    compensation: number,
    onReply: (reply: OverdubPreviewReply) => void
): PreviewBranch {
    const { context, destination, snapshot, startFrame, feedback, fadeFrames } = input;
    const pages = createOverdubPages(snapshot.length, startFrame);
    const views = openOverdubPages(pages);
    const gate = context.createGain();
    const node = new AudioWorkletNode(context, 'loop-station-overdub-preview', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        processorOptions: pages,
    });
    let worker: Worker | undefined;
    try {
        worker = new Worker(new URL('../workers/loopStationOverdubWorker.ts', import.meta.url), { type: 'module' });
        worker.onmessage = ({ data }: MessageEvent<OverdubPreviewReply>) => onReply(data);
        worker.onerror = () => onReply({ type: 'error', reason: 'The live overdub worker stopped unexpectedly.' });
        node.onprocessorerror = () =>
            onReply({ type: 'error', reason: 'The live overdub audio output stopped unexpectedly.' });
        node.connect(gate);
        gate.connect(destination);

        const baseLeft = snapshot.getChannelData(0).slice();
        const baseRight = snapshot.getChannelData(snapshot.numberOfChannels === 1 ? 0 : 1).slice();
        const init: OverdubPreviewInit = {
            type: 'init',
            pages,
            capture: { sab: capture.sab, channelCount: capture.channelCount },
            baseLeft,
            baseRight,
            compensation,
            fadeFrames,
            feedback,
            sampleRate: context.sampleRate,
        };
        worker.postMessage(init, [baseLeft.buffer, baseRight.buffer]);
        return { node, gate, worker, views };
    } catch (error) {
        runAllEffects([() => worker?.terminate(), () => node.disconnect(), () => gate.disconnect()]);
        throw error;
    }
}

function loadWorklet(context: AudioContext): Promise<void> {
    const pending = workletLoads.get(context);
    if (pending) {
        return pending;
    }
    const load = context.audioWorklet.addModule(loopStationOverdubProcessorUrl).catch((error: unknown) => {
        workletLoads.delete(context);
        throw error;
    });
    workletLoads.set(context, load);
    return load;
}
