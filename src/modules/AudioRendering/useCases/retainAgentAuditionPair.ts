import { type AgentMeasurementArtifact } from '../models/AgentMeasurementArtifact';
import { AGENT_MEASUREMENT_RETENTION_POLICY } from '../models/AgentMeasurementRetentionPolicy';
import { agentMeasurementArtifactStore } from '../stores/agentMeasurementArtifactStore';

import { findLoudestExcerptStart } from './findLoudestExcerptStart';
import { pruneExpiredAgentMeasurementArtifacts } from './pruneExpiredAgentMeasurementArtifacts';
import { scheduleAgentMeasurementArtifactExpiry } from './scheduleAgentMeasurementArtifactExpiry';

const PCM_SAMPLE_BYTE_SIZE = Float32Array.BYTES_PER_ELEMENT;

type MeasuredRender = {
    contentAddress: string;
    buffer: AudioBuffer;
};

type AuditionCandidate = {
    baseline: MeasuredRender;
    preview: MeasuredRender;
};

/** A measured render and the part of it that is kept: the whole buffer from frame 0, or an excerpt. */
type KeptRender = {
    contentAddress: string;
    measured: AudioBuffer;
    buffer: AudioBuffer;
    firstFrame: number;
};

function frameBytes(buffer: AudioBuffer): number {
    return buffer.numberOfChannels * PCM_SAMPLE_BYTE_SIZE;
}

function isOneRender({ baseline, preview }: AuditionCandidate): boolean {
    return baseline.contentAddress === preview.contentAddress;
}

/** What keeping both sides whole costs; one address on both sides is one artifact. */
function wholeBytes(candidate: AuditionCandidate): number {
    const { baseline, preview } = candidate;
    const baselineBytes = baseline.buffer.length * frameBytes(baseline.buffer);
    if (isOneRender(candidate)) {
        return baselineBytes;
    }
    return baselineBytes + preview.buffer.length * frameBytes(preview.buffer);
}

function whole(render: MeasuredRender): KeptRender {
    return { contentAddress: render.contentAddress, measured: render.buffer, buffer: render.buffer, firstFrame: 0 };
}

/** Copied into a buffer of its own, so the whole render can be freed. */
function excerpt(render: MeasuredRender, firstFrame: number, frameCount: number): KeptRender {
    if (firstFrame === 0 && frameCount === render.buffer.length) {
        return whole(render);
    }
    const buffer = new AudioBuffer({
        length: frameCount,
        numberOfChannels: render.buffer.numberOfChannels,
        sampleRate: render.buffer.sampleRate,
    });
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
        buffer.copyToChannel(
            render.buffer.getChannelData(channel).subarray(firstFrame, firstFrame + frameCount),
            channel
        );
    }
    return { contentAddress: render.contentAddress, measured: render.buffer, buffer, firstFrame };
}

/**
 * Cuts both sides to the same fraction of their own render, placed where the baseline is loudest, so
 * renders of different lengths still compare the same stretch. Where the tempo map changes inside
 * the song that fraction is only approximately the same music.
 */
function cutToShare(candidate: AuditionCandidate, share: number): KeptRender[] | null {
    const { baseline, preview } = candidate;
    const baselineFrames = baseline.buffer.length;
    const ratio = preview.buffer.length / baselineFrames;
    const previewFrameBytes = isOneRender(candidate) ? 0 : frameBytes(preview.buffer);
    // Scaling rounds each end of the preview's excerpt, which can add one frame to it.
    const roundingBytes = ratio === 1 ? 0 : previewFrameBytes;
    const bytesPerFrame = frameBytes(baseline.buffer) + previewFrameBytes * ratio;
    const frames = Math.min(baselineFrames, Math.floor((share - roundingBytes) / bytesPerFrame));
    if (frames < 1) {
        return null;
    }
    const first = findLoudestExcerptStart({
        channels: Array.from({ length: baseline.buffer.numberOfChannels }, (_unused, channel) =>
            baseline.buffer.getChannelData(channel)
        ),
        excerptFrames: frames,
        stepFrames: Math.round(baseline.buffer.sampleRate),
    });
    const previewFirst = Math.round(first * ratio);
    const previewEnd = Math.min(preview.buffer.length, Math.round((first + frames) * ratio));
    if (previewEnd <= previewFirst) {
        return null;
    }
    const keptBaseline = excerpt(baseline, first, frames);
    if (isOneRender(candidate)) {
        return [keptBaseline];
    }
    return [keptBaseline, excerpt(preview, previewFirst, previewEnd - previewFirst)];
}

/** The longest candidate that fits the share, whole; when none does, an excerpt of the shortest. */
function chooseSides(candidates: readonly AuditionCandidate[], share: number): KeptRender[] | null {
    const byLength = [...candidates].sort(
        (left, right) => left.baseline.buffer.duration - right.baseline.buffer.duration
    );
    const longestFitting = byLength.findLast((candidate) => wholeBytes(candidate) <= share);
    if (longestFitting !== undefined) {
        const sides = [whole(longestFitting.baseline)];
        return isOneRender(longestFitting) ? sides : [...sides, whole(longestFitting.preview)];
    }
    const [shortest] = byLength;
    return shortest === undefined ? null : cutToShare(shortest, share);
}

function toArtifact(render: KeptRender, sourceRevision: string, renderedAt: number): AgentMeasurementArtifact {
    const { measured, buffer } = render;
    return {
        owner: 'agent-measurement',
        retention: 'session',
        contentAddress: render.contentAddress,
        sourceRevision,
        renderedAt,
        sampleRate: measured.sampleRate,
        frameCount: measured.length,
        channelCount: measured.numberOfChannels,
        durationSeconds: measured.duration,
        firstFrame: render.firstFrame,
        byteSize: buffer.length * frameBytes(buffer),
        buffer,
    };
}

/** Writes both sides at once, evicting the oldest of the others until they fit the byte limit. */
function storeArtifacts(incoming: readonly AgentMeasurementArtifact[], now: number): void {
    pruneExpiredAgentMeasurementArtifacts(now);
    const replaced = new Set(incoming.map((artifact) => artifact.contentAddress));
    const others = (agentMeasurementArtifactStore.value?.artifacts ?? [])
        .filter((artifact) => !replaced.has(artifact.contentAddress))
        .sort((left, right) => left.renderedAt - right.renderedAt);
    let bytes = [...others, ...incoming].reduce((total, artifact) => total + artifact.byteSize, 0);
    let evicted = 0;
    while (evicted < others.length && bytes > AGENT_MEASUREMENT_RETENTION_POLICY.maxPcmBytes) {
        bytes -= others[evicted]!.byteSize;
        evicted++;
    }
    agentMeasurementArtifactStore.set({ artifacts: [...others.slice(evicted), ...incoming] });
    scheduleAgentMeasurementArtifactExpiry(now);
}

/**
 * Keeps at most one baseline and preview pair for one target, the only audio anything plays back.
 * The candidates are the ranges that pair could be played over, and `pairsSharing` is how many
 * targets must fit the byte limit together. A measurement that stops before it reports never calls
 * this, so the store stays as it found it.
 */
export function retainAgentAuditionPair(input: {
    candidates: readonly AuditionCandidate[];
    sourceRevision: string;
    pairsSharing: number;
    now?: number;
}): void {
    const share = Math.floor(AGENT_MEASUREMENT_RETENTION_POLICY.maxPcmBytes / input.pairsSharing);
    const sides = chooseSides(input.candidates, share);
    if (sides === null) {
        return;
    }
    const now = input.now ?? Date.now();
    storeArtifacts(
        sides.map((side) => toArtifact(side, input.sourceRevision, now)),
        now
    );
}
