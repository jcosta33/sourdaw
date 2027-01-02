import { FLOAT32_WAV_HEADER_BYTES } from '#/infra/archive/float32WavCodec';

import { type ProjectClip, type ProjectData, type ProjectTrack } from '../../../models/ProjectData';
import { isProjectFileTooLargeError, type ProjectFileTooLargeError } from '../../../models/ProjectFileTooLargeError';
import { type PortableAudioExportSource } from '../../../repositories/project/portableProjectBundleWriter';

type FormatProjectExportTooLargeMessageInput = {
    error: unknown;
    isDiskSpaceError: boolean;
    snapshot?: ProjectData;
    audioBuffers?: Record<string, PortableAudioExportSource>;
    originalMedia?: ReadonlyMap<string, Blob>;
    rootDocumentBytes?: Uint8Array | null;
};

type LargestRecording = {
    label: string;
    bytes: number;
    durationSeconds: number;
};

const BINARY_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB'] as const;
const FOLDER_SUGGESTION = 'Save to a project folder instead.';
const FALLBACK_MESSAGE = `Project not exported — it holds too much audio for one project file. ${FOLDER_SUGGESTION}`;

function addClipLabels(clip: ProjectClip, trackLabel: string, labels: Map<string, string>): void {
    const clipLabel = clip.name.trim() || trackLabel;
    if (!clipLabel) {
        return;
    }
    const candidateIds = [clip.bufferId, clip.audioBufferId, clip.originalAudioBufferId, clip.denoisedAudioBufferId];
    for (const id of candidateIds) {
        if (id && !labels.has(id)) {
            labels.set(id, clipLabel);
        }
    }
}

function addTrackLabels(tracks: readonly ProjectTrack[], labels: Map<string, string>): void {
    for (const track of tracks) {
        const trackLabel = track.name.trim();
        const frozenBufferId = track.freezeState.frozenBufferId ?? track.frozenBufferId;
        if (frozenBufferId && !labels.has(frozenBufferId) && trackLabel) {
            labels.set(frozenBufferId, trackLabel);
        }
        for (const clip of track.clips) {
            addClipLabels(clip, trackLabel, labels);
        }
        for (const alternative of track.alternatives) {
            for (const clip of alternative.clips) {
                addClipLabels(clip, trackLabel, labels);
            }
        }
    }
}

function buildBufferLabelMap(snapshot?: ProjectData): Map<string, string> {
    const labels = new Map<string, string>();
    if (!snapshot) {
        return labels;
    }
    addTrackLabels(snapshot.arrangement.tracks, labels);
    for (const arrangement of snapshot.arrangements ?? []) {
        if (arrangement.tracks?.tracks) {
            addTrackLabels(arrangement.tracks.tracks, labels);
        }
    }
    for (const slot of snapshot.loopStation?.slots ?? []) {
        if (slot.audioBufferId && !labels.has(slot.audioBufferId)) {
            labels.set(slot.audioBufferId, `Loop pad ${String(slot.row + 1)}`);
        }
    }
    return labels;
}

function findLargestAudioRecording(
    labels: ReadonlyMap<string, string>,
    audioBuffers?: Record<string, PortableAudioExportSource>
): { audioBytes: number; largest: LargestRecording | null } {
    let audioBytes = 0;
    let largest: LargestRecording | null = null;
    for (const [bufferId, source] of Object.entries(audioBuffers ?? {})) {
        const wavBytes =
            FLOAT32_WAV_HEADER_BYTES + source.length * source.numberOfChannels * Float32Array.BYTES_PER_ELEMENT;
        audioBytes += wavBytes;
        const durationSeconds = source.sampleRate > 0 ? source.length / source.sampleRate : 0;
        const isLarger = largest === null || wavBytes > largest.bytes;
        const isLongerTie = largest !== null && wavBytes === largest.bytes && durationSeconds > largest.durationSeconds;
        if (isLarger || isLongerTie) {
            largest = {
                label: labels.get(bufferId) ?? bufferId,
                bytes: wavBytes,
                durationSeconds,
            };
        }
    }
    return { audioBytes, largest };
}

function measureProjectExportSize(input: {
    labels: ReadonlyMap<string, string>;
    audioBuffers?: Record<string, PortableAudioExportSource>;
    originalMedia?: ReadonlyMap<string, Blob>;
    rootDocumentBytes?: Uint8Array | null;
}): { totalBytes: number; mediaBytes: number; largest: LargestRecording | null } {
    const { audioBytes, largest } = findLargestAudioRecording(input.labels, input.audioBuffers);
    let originalBytes = 0;
    for (const blob of input.originalMedia?.values() ?? []) {
        originalBytes += blob.size;
    }

    const mediaBytes = audioBytes + originalBytes;
    const totalBytes = mediaBytes + (input.rootDocumentBytes?.byteLength ?? 0);
    return { totalBytes, mediaBytes, largest };
}

function formatBinaryBytes(bytes: number): string {
    if (bytes < 1024) {
        return `${String(Math.round(bytes))} B`;
    }
    let value = bytes;
    let unitIndex = 0;
    while (value >= 1024 && unitIndex < BINARY_UNITS.length - 1) {
        value /= 1024;
        unitIndex += 1;
    }
    let rounded = Math.round(value * 10) / 10;
    if (rounded >= 1024 && unitIndex < BINARY_UNITS.length - 1) {
        rounded = Math.round((rounded / 1024) * 10) / 10;
        unitIndex += 1;
    }
    const formatted = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
    return `${formatted} ${BINARY_UNITS[unitIndex] ?? 'TiB'}`;
}

function formatDuration(seconds: number): string {
    const totalSeconds = Math.max(0, Math.round(seconds));
    if (totalSeconds < 60) {
        return `${String(totalSeconds)} s`;
    }
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    if (hours > 0) {
        return minutes > 0 ? `${String(hours)} hr ${String(minutes)} min` : `${String(hours)} hr`;
    }
    return `${String(minutes)} min`;
}

function formatLargestRecordingClause(largest: LargestRecording | null): string {
    if (!largest) {
        return '';
    }
    return ` Largest recording: "${largest.label}" (${formatBinaryBytes(largest.bytes)}, ${formatDuration(largest.durationSeconds)}).`;
}

function formatLimitClause(error: ProjectFileTooLargeError): string | null {
    if (error.limitBytes === undefined) {
        return null;
    }
    const formattedLimit = formatBinaryBytes(error.limitBytes);
    switch (error.reason) {
        case 'in-memory-download':
            return `the browser download limit is ${formattedLimit}`;
        case 'single-recording-wav-limit':
            return `a single recording exceeds the ${formattedLimit} WAV file limit`;
        case 'project-metadata-limit':
            return `project metadata exceeds the ${formattedLimit} limit`;
        case 'entry-count-limit':
        case 'archive-limit':
        case undefined:
            return `the project file limit is ${formattedLimit}`;
    }
}

function formatTooLargeSummary(reportedTotalBytes: number, limitClause: string | null): string {
    if (reportedTotalBytes > 0 && limitClause !== null) {
        return `Project not exported — it is ${formatBinaryBytes(reportedTotalBytes)} and ${limitClause}.`;
    }
    if (limitClause !== null) {
        return `Project not exported — ${limitClause}.`;
    }
    return `Project not exported — it is ${formatBinaryBytes(reportedTotalBytes)}, which exceeds the project file limit.`;
}

export function formatProjectExportTooLargeMessage(input: FormatProjectExportTooLargeMessageInput): string {
    const labels = buildBufferLabelMap(input.snapshot);
    const { totalBytes, mediaBytes, largest } = measureProjectExportSize({
        labels,
        audioBuffers: input.audioBuffers,
        originalMedia: input.originalMedia,
        rootDocumentBytes: input.rootDocumentBytes,
    });
    const largestClause = formatLargestRecordingClause(largest);

    if (input.isDiskSpaceError) {
        const sizeClause = totalBytes > 0 ? ` This project is ${formatBinaryBytes(totalBytes)}.` : '';
        return `Project not exported — there is not enough disk or storage space.${sizeClause}${largestClause} ${FOLDER_SUGGESTION}`;
    }

    if (!isProjectFileTooLargeError(input.error)) {
        return FALLBACK_MESSAGE;
    }

    const hasSizeDetails =
        input.error.limitBytes !== undefined || input.error.actualBytes !== undefined || mediaBytes > 0;
    if (!hasSizeDetails) {
        return FALLBACK_MESSAGE;
    }

    const reportedTotalBytes = totalBytes > 0 ? totalBytes : (input.error.actualBytes ?? 0);
    const summary = formatTooLargeSummary(reportedTotalBytes, formatLimitClause(input.error));
    return `${summary}${largestClause} ${FOLDER_SUGGESTION}`;
}
