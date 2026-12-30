import { type ReactElement, useId } from 'react';

import { readSamplePeaks } from '../../models/SamplePeaks';

const COLUMNS = 200;
const HEIGHT = 48;
const MIDDLE = HEIGHT / 2;
/** Silence still draws a hairline. */
const MINIMUM_REACH = 0.5;

/** One closed outline, mirrored about the middle. */
function outlinePath(buffer: AudioBuffer): string {
    const channels = Array.from({ length: buffer.numberOfChannels }, (_, index) => buffer.getChannelData(index));
    const reaches = readSamplePeaks(channels, COLUMNS).map((peak) =>
        Math.max(MINIMUM_REACH, Math.min(1, peak) * MIDDLE)
    );
    const upper = reaches.map((reach, column) => `L${column + 0.5} ${MIDDLE - reach}`);
    const lower = reaches.map((reach, column) => `L${column + 0.5} ${MIDDLE + reach}`);
    return `M0 ${MIDDLE}${upper.join('')}L${COLUMNS} ${MIDDLE}${lower.reverse().join('')}Z`;
}

type SampleWaveformProps = {
    buffer: AudioBuffer;
    /** How much of the sample has sounded, from 0 to 1. */
    played: number;
    label: string;
};

export function SampleWaveform({ buffer, played, label }: SampleWaveformProps): ReactElement {
    const clipId = useId();
    const path = outlinePath(buffer);
    const playedWidth = played * COLUMNS;

    return (
        <svg
            viewBox={`0 0 ${COLUMNS} ${HEIGHT}`}
            preserveAspectRatio="none"
            role="img"
            aria-label={label}
            className="block h-12 w-full text-screen-lit forced-colors:text-[CanvasText]"
        >
            <clipPath id={clipId}>
                <rect width={playedWidth} height={HEIGHT} />
            </clipPath>
            <path d={path} fill="currentColor" opacity={0.42} />
            <path d={path} fill="currentColor" clipPath={`url(#${clipId})`} />
            {played > 0 ? (
                <line
                    x1={playedWidth}
                    x2={playedWidth}
                    y2={HEIGHT}
                    stroke="currentColor"
                    vectorEffect="non-scaling-stroke"
                />
            ) : null}
        </svg>
    );
}
