import { type AgentMeasurementArtifact } from '../models/AgentMeasurementArtifact';
import { AGENT_MEASUREMENT_RETENTION_POLICY } from '../models/AgentMeasurementRetentionPolicy';
import { agentMeasurementArtifactStore } from '../stores/agentMeasurementArtifactStore';

import { findLoudestExcerptStart } from './findLoudestExcerptStart';
import { pruneExpiredAgentMeasurementArtifacts } from './pruneExpiredAgentMeasurementArtifacts';
import { readAgentAuditionPairId } from './readAgentAuditionPairId';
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
    excerptLoudness: AgentMeasurementArtifact['excerptLoudness'];
};

/** `preview` is null when one address is on both sides, which is one artifact. */
type KeptPair = { baseline: KeptRender; preview: KeptRender | null };

/** One stored pair's artifacts, which are written and evicted together. */
type StoredPair = { renderedAt: number; artifacts: AgentMeasurementArtifact[] };

type ReadLoudness = (buffer: AudioBuffer) => AgentMeasurementArtifact['excerptLoudness'];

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
    return {
        contentAddress: render.contentAddress,
        measured: render.buffer,
        buffer: render.buffer,
        firstFrame: 0,
        excerptLoudness: null,
    };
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
    return {
        contentAddress: render.contentAddress,
        measured: render.buffer,
        buffer,
        firstFrame,
        excerptLoudness: null,
    };
}

/**
 * Cuts both sides to the same fraction of their own render, placed where the baseline is loudest, so
 * renders of different lengths still compare the same stretch. Where the tempo map changes inside
 * the song that fraction is only approximately the same music.
 */
function cutToShare(candidate: AuditionCandidate, share: number, readLoudness: ReadLoudness): KeptPair | null {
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
    // The measured figures describe the whole range; the gains have to match what is heard.
    function heard(side: KeptRender): KeptRender {
        return { ...side, excerptLoudness: readLoudness(side.buffer) };
    }
    const keptBaseline = heard(excerpt(baseline, first, frames));
    if (isOneRender(candidate)) {
        return { baseline: keptBaseline, preview: null };
    }
    return { baseline: keptBaseline, preview: heard(excerpt(preview, previewFirst, previewEnd - previewFirst)) };
}

/** The longest candidate that fits the share, whole; when none does, an excerpt of the shortest. */
function chooseSides(
    candidates: readonly AuditionCandidate[],
    share: number,
    readLoudness: ReadLoudness
): KeptPair | null {
    const byLength = [...candidates].sort(
        (left, right) => left.baseline.buffer.duration - right.baseline.buffer.duration
    );
    const longestFitting = byLength.findLast((candidate) => wholeBytes(candidate) <= share);
    if (longestFitting !== undefined) {
        const preview = isOneRender(longestFitting) ? null : whole(longestFitting.preview);
        return { baseline: whole(longestFitting.baseline), preview };
    }
    const [shortest] = byLength;
    return shortest === undefined ? null : cutToShare(shortest, share, readLoudness);
}

function toArtifact(
    render: KeptRender,
    pair: { pairId: string; sourceRevision: string; renderedAt: number }
): AgentMeasurementArtifact {
    const { measured, buffer } = render;
    return {
        owner: 'agent-measurement',
        retention: 'session',
        contentAddress: render.contentAddress,
        pairId: pair.pairId,
        sourceRevision: pair.sourceRevision,
        renderedAt: pair.renderedAt,
        sampleRate: measured.sampleRate,
        frameCount: measured.length,
        channelCount: measured.numberOfChannels,
        durationSeconds: measured.duration,
        firstFrame: render.firstFrame,
        excerptLoudness: render.excerptLoudness,
        byteSize: buffer.length * frameBytes(buffer),
        buffer,
    };
}

/** The other kept pairs, each whole, oldest first. */
function otherPairs(pairId: string): StoredPair[] {
    const pairs = new Map<string, StoredPair>();
    for (const artifact of agentMeasurementArtifactStore.value?.artifacts ?? []) {
        if (artifact.pairId === pairId) {
            continue;
        }
        const pair = pairs.get(artifact.pairId);
        if (pair === undefined) {
            pairs.set(artifact.pairId, { renderedAt: artifact.renderedAt, artifacts: [artifact] });
            continue;
        }
        pair.artifacts.push(artifact);
    }
    return [...pairs.values()].sort((left, right) => left.renderedAt - right.renderedAt);
}

function totalBytes(artifacts: readonly AgentMeasurementArtifact[]): number {
    return artifacts.reduce((total, artifact) => total + artifact.byteSize, 0);
}

/** Writes both sides at once, evicting the oldest of the other pairs until everything fits the byte limit. */
function storePair(pairId: string, incoming: readonly AgentMeasurementArtifact[], now: number): void {
    pruneExpiredAgentMeasurementArtifacts(now);
    const others = otherPairs(pairId);
    let bytes = totalBytes([...others.flatMap((pair) => pair.artifacts), ...incoming]);
    let evicted = 0;
    for (const pair of others) {
        if (bytes <= AGENT_MEASUREMENT_RETENTION_POLICY.maxPcmBytes) {
            break;
        }
        bytes -= totalBytes(pair.artifacts);
        evicted++;
    }
    const survivors = others.slice(evicted).flatMap((pair) => pair.artifacts);
    agentMeasurementArtifactStore.set({ artifacts: [...survivors, ...incoming] });
    scheduleAgentMeasurementArtifactExpiry(now);
}

/**
 * Keeps at most one baseline and preview pair for one target, the only audio anything plays back.
 * The candidates are the ranges that pair could be played over, and `pairsSharing` is how many
 * targets must fit the byte limit together. A measurement unit or planner preview that stops before
 * it reports never calls this; a goal preview of several tracks runs one unit per track, so the
 * tracks already finished keep their pairs when a later one stops.
 */
export function retainAgentAuditionPair(input: {
    candidates: readonly AuditionCandidate[];
    sourceRevision: string;
    pairsSharing: number;
    /** The integrated loudness of a kept excerpt, which only a measuring module can read. */
    readLoudness: ReadLoudness;
    now?: number;
}): void {
    const share = Math.floor(AGENT_MEASUREMENT_RETENTION_POLICY.maxPcmBytes / input.pairsSharing);
    const kept = chooseSides(input.candidates, share, input.readLoudness);
    if (kept === null) {
        return;
    }
    const { baseline, preview } = kept;
    const now = input.now ?? Date.now();
    const pairId = readAgentAuditionPairId(baseline.contentAddress, (preview ?? baseline).contentAddress);
    const sides = preview === null ? [baseline] : [baseline, preview];
    storePair(
        pairId,
        sides.map((side) => toArtifact(side, { pairId, sourceRevision: input.sourceRevision, renderedAt: now })),
        now
    );
}
