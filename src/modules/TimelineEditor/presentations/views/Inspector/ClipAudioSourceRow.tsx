import { type ReactElement, useSyncExternalStore } from 'react';

import {
    getCachedAudioBuffer,
    getCachedAudioBufferWaveformPeaks,
    subscribeToAudioBufferCache,
} from '#/modules/AudioEngine/useCases';

import { InspectorFoldRow } from './InspectorFoldRow';

const PREVIEW_PEAK_BINS = 114;

function subscribeNoop(): () => void {
    return () => {};
}

function maxSamplePeak(channelData: Float32Array, start: number, end: number): number {
    let peak = 0;
    const limit = Math.min(end, channelData.length);
    for (let idx = start; idx < limit; idx++) {
        const sample = channelData[idx];
        if (sample !== undefined) {
            peak = Math.max(peak, Math.abs(sample));
        }
    }
    return peak;
}

function computeChannelPeaks(channelData: Float32Array, numBins: number): number[] {
    if (channelData.length === 0 || numBins <= 0) {
        return [];
    }
    const peaks: number[] = [];
    const samplesPerBin = channelData.length / numBins;
    for (let bin = 0; bin < numBins; bin++) {
        const start = Math.floor(bin * samplesPerBin);
        const end = Math.max(start + 1, Math.floor((bin + 1) * samplesPerBin));
        peaks.push(Math.min(1, maxSamplePeak(channelData, start, end)));
    }
    return peaks;
}

function readPreviewPeaks(audioBufferId: string | undefined, buffer: AudioBuffer | null): number[] | null {
    if (!audioBufferId || buffer === null) {
        return null;
    }
    const cached = getCachedAudioBufferWaveformPeaks({ bufferId: audioBufferId, numBins: PREVIEW_PEAK_BINS });
    const hasSignal = cached.some((value) => value > 0);
    if (hasSignal) {
        return Array.from(cached);
    }
    return computeChannelPeaks(buffer.getChannelData(0), PREVIEW_PEAK_BINS);
}

function readCachedBufferOrNull(audioBufferId: string | undefined): AudioBuffer | null {
    if (!audioBufferId) {
        return null;
    }
    return getCachedAudioBuffer({ bufferId: audioBufferId });
}

export function useClipAudioPreview(audioBufferId: string | undefined): {
    buffer: AudioBuffer | null;
    peaks: number[] | null;
    sourceDurationSeconds: number | null;
} {
    const subscribe = audioBufferId ? subscribeToAudioBufferCache : subscribeNoop;
    const buffer = useSyncExternalStore(subscribe, () => readCachedBufferOrNull(audioBufferId));
    const peaks = readPreviewPeaks(audioBufferId, buffer);
    const sourceDurationSeconds = buffer ? buffer.duration : null;

    return { buffer, peaks, sourceDurationSeconds };
}

function formatDurationClock(durationSeconds: number): string {
    const totalSeconds = Math.max(0, Math.round(durationSeconds));
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = String(totalSeconds % 60).padStart(2, '0');
    return `${minutes}:${seconds}`;
}

function formatSampleRate(sampleRate: number): string {
    const khz = sampleRate / 1000;
    if (Number.isInteger(khz)) {
        return `${khz} kHz`;
    }
    return `${khz.toFixed(1)} kHz`;
}

function formatChannelLayout(channels: number): string {
    if (channels === 1) {
        return 'mono';
    }
    if (channels === 2) {
        return 'stereo';
    }
    return `${channels} ch`;
}

function formatAudioSourceSummary(buffer: AudioBuffer | null): string {
    if (buffer === null) {
        return 'No audio';
    }
    const duration = formatDurationClock(buffer.duration);
    const sampleRate = formatSampleRate(buffer.sampleRate);
    const channels = formatChannelLayout(buffer.numberOfChannels);
    return `${duration}, ${sampleRate}, ${channels}`;
}

function AudioSourceDetails({
    buffer,
    audioBufferId,
}: {
    buffer: AudioBuffer | null;
    audioBufferId?: string;
}): ReactElement {
    if (buffer === null) {
        return <p className="text-[11px] leading-[15px] text-text-tertiary">No audio buffer loaded.</p>;
    }
    const duration = formatDurationClock(buffer.duration);
    const sampleRate = formatSampleRate(buffer.sampleRate);
    const channels = formatChannelLayout(buffer.numberOfChannels);

    return (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[11px] leading-[15px]">
            <dt className="text-text-tertiary">Duration</dt>
            <dd className="text-right tabular-nums text-text-secondary">{duration}</dd>
            <dt className="text-text-tertiary">Sample rate</dt>
            <dd className="text-right tabular-nums text-text-secondary">{sampleRate}</dd>
            <dt className="text-text-tertiary">Channels</dt>
            <dd className="text-right text-text-secondary">{channels}</dd>
            {audioBufferId ? (
                <>
                    <dt className="text-text-tertiary">Buffer ID</dt>
                    <dd className="truncate text-right tabular-nums text-text-tertiary" title={audioBufferId}>
                        {audioBufferId}
                    </dd>
                </>
            ) : null}
        </dl>
    );
}

type ClipAudioSourceRowProps = {
    audioBufferId?: string;
};

export const ClipAudioSourceRow = ({ audioBufferId }: ClipAudioSourceRowProps): ReactElement => {
    const { buffer } = useClipAudioPreview(audioBufferId);
    const summary = formatAudioSourceSummary(buffer);

    return (
        <InspectorFoldRow name="Audio source" value={summary}>
            <AudioSourceDetails buffer={buffer} audioBufferId={audioBufferId} />
        </InspectorFoldRow>
    );
};
