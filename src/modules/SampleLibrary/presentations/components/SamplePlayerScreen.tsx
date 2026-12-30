import { type ReactElement } from 'react';

import { formatPlayTime } from '../../models/SamplePlayerText';

import { SampleWaveform } from './SampleWaveform';
import { SourceBpmField } from './SourceBpmField';

type SamplePlayerScreenProps = {
    sample: { id: string; name: string };
    /** Undefined until the sample's audio has been decoded. */
    buffer: AudioBuffer | null;
    seconds: number;
    durationSec: number | undefined;
    keyLabel: { symbol: string; spoken: string } | undefined;
    sourceBpm: string;
    onSourceBpmCommit: (draft: string) => void;
    sourceBpmDescribedBy?: string;
};

const FIGURE_CLASS_NAME = 'block font-display text-[19px] [font-weight:var(--weight-large)] leading-6 tabular-nums';
const CAPTION_CLASS_NAME = 'block text-[11px] leading-[14px] text-screen-label';

export function SamplePlayerScreen({
    sample,
    buffer,
    seconds,
    durationSec,
    keyLabel,
    sourceBpm,
    onSourceBpmCommit,
    sourceBpmDescribedBy,
}: SamplePlayerScreenProps): ReactElement {
    const total = durationSec === undefined ? '-' : formatPlayTime(durationSec);
    const played = durationSec ? Math.min(1, seconds / durationSec) : 0;

    return (
        <div className="daw-screen rounded pt-2 pb-[9px] text-screen-lit">
            {buffer ? (
                <SampleWaveform
                    size="player"
                    buffer={buffer}
                    played={played}
                    label={`${sample.name}, ${seconds.toFixed(1)} of ${buffer.duration.toFixed(1)} seconds played`}
                />
            ) : (
                <div className="h-12" />
            )}
            <div className="flex justify-between gap-2 overflow-hidden px-[11px] pt-[7px] whitespace-nowrap">
                <SourceBpmField
                    key={sample.id}
                    value={sourceBpm}
                    onCommit={onSourceBpmCommit}
                    describedBy={sourceBpmDescribedBy}
                />
                <div>
                    <span aria-hidden="true" className={FIGURE_CLASS_NAME}>
                        {keyLabel?.symbol ?? '-'}
                    </span>
                    <span className="sr-only">{keyLabel?.spoken ?? 'Unknown'}</span>
                    <span className={CAPTION_CLASS_NAME}>Key</span>
                </div>
                <div>
                    <span className={FIGURE_CLASS_NAME}>{formatPlayTime(seconds)}</span>
                    <span className={CAPTION_CLASS_NAME}>of {total}</span>
                </div>
            </div>
        </div>
    );
}
