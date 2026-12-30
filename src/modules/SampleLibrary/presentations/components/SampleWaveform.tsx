import { type ReactElement, useId } from 'react';

import { cn } from '#/utils/Styles/cn';

import { readBufferChannels, readSamplePeaks } from '../../models/SamplePeaks';

const PLAYER_COLUMNS = 200;
const PLAYER_HEIGHT = 48;
const ROW_HEIGHT = 14;
/** Silence still draws a hairline. */
const MINIMUM_REACH = 0.5;

/** One closed outline, mirrored about the middle. */
function outlinePath(peaks: readonly number[], height: number): string {
    const middle = height / 2;
    const reaches = peaks.map((peak) => Math.max(MINIMUM_REACH, Math.min(1, peak) * middle));
    const upper = reaches.map((reach, column) => `L${column + 0.5} ${middle - reach}`);
    const lower = reaches.map((reach, column) => `L${column + 0.5} ${middle + reach}`);
    return `M0 ${middle}${upper.join('')}L${peaks.length} ${middle}${lower.reverse().join('')}Z`;
}

type PlayerWaveformProps = {
    size: 'player';
    buffer: AudioBuffer;
    /** How much of the sample has sounded, from 0 to 1. */
    played: number;
    label: string;
};

type RowWaveformProps = {
    size: 'row';
    peaks: readonly number[];
    playing: boolean;
};

function PlayerWaveform({ buffer, played, label }: PlayerWaveformProps): ReactElement {
    const clipId = useId();
    const path = outlinePath(readSamplePeaks(readBufferChannels(buffer), PLAYER_COLUMNS), PLAYER_HEIGHT);
    const playedWidth = played * PLAYER_COLUMNS;

    return (
        <svg
            viewBox={`0 0 ${PLAYER_COLUMNS} ${PLAYER_HEIGHT}`}
            preserveAspectRatio="none"
            role="img"
            aria-label={label}
            className="block h-12 w-full text-screen-lit forced-colors:text-[CanvasText]"
        >
            <clipPath id={clipId}>
                <rect width={playedWidth} height={PLAYER_HEIGHT} />
            </clipPath>
            <path d={path} fill="currentColor" opacity={0.42} />
            <path d={path} fill="currentColor" clipPath={`url(#${clipId})`} />
            {played > 0 ? (
                <line
                    x1={playedWidth}
                    x2={playedWidth}
                    y2={PLAYER_HEIGHT}
                    stroke="currentColor"
                    vectorEffect="non-scaling-stroke"
                />
            ) : null}
        </svg>
    );
}

/** Decorative: the row it sits in already names the sample. */
function RowWaveform({ peaks, playing }: RowWaveformProps): ReactElement {
    return (
        <svg
            viewBox={`0 0 ${peaks.length} ${ROW_HEIGHT}`}
            preserveAspectRatio="none"
            aria-hidden="true"
            className={cn(
                'mt-[3px] block h-3.5 w-full forced-colors:text-[CanvasText]',
                playing ? 'text-lit' : 'text-text-secondary'
            )}
        >
            <path d={outlinePath(peaks, ROW_HEIGHT)} fill="currentColor" />
        </svg>
    );
}

export function SampleWaveform(props: PlayerWaveformProps | RowWaveformProps): ReactElement {
    if (props.size === 'row') {
        return <RowWaveform {...props} />;
    }
    return <PlayerWaveform {...props} />;
}
