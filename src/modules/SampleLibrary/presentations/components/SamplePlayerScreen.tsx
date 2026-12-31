import { type ReactElement } from 'react';

import { type SampleOutline } from '#/utils/sampleOutline';

import { formatPlayTime } from '../../models/SamplePlayerText';

import { SampleWaveform } from './SampleWaveform';
import { SourceBpmField } from './SourceBpmField';

type SamplePlayerScreenProps = {
    sample: { id: string; name: string };
    /** Null until the sample's audio has been read. */
    outline: SampleOutline | null;
    seconds: number;
    durationSec: number | undefined;
    keyLabel: { symbol: string; spoken: string } | undefined;
    sourceBpm: string;
    onSourceBpmCommit: (draft: string) => void;
    onSourceBpmRejectedChange: (rejected: boolean) => void;
    sourceBpmDescribedBy?: string;
};

const FIGURE_CLASS_NAME = 'block font-display text-[19px] [font-weight:var(--weight-large)] leading-6 tabular-nums';
const CAPTION_CLASS_NAME = 'block text-[11px] leading-[14px] text-screen-label';

export function SamplePlayerScreen({
    sample,
    outline,
    seconds,
    durationSec,
    keyLabel,
    sourceBpm,
    onSourceBpmCommit,
    onSourceBpmRejectedChange,
    sourceBpmDescribedBy,
}: SamplePlayerScreenProps): ReactElement {
    let total = '-';
    let played = 0;
    if (durationSec !== undefined) {
        total = formatPlayTime(durationSec);
    }
    if (durationSec) {
        played = Math.min(1, seconds / durationSec);
    }

    return (
        <div className="daw-screen rounded pt-2 pb-[9px] text-screen-lit">
            {outline ? (
                <SampleWaveform
                    size="player"
                    peaks={outline.peaks}
                    played={played}
                    label={`${sample.name}, ${seconds.toFixed(1)} of ${outline.durationSec.toFixed(1)} seconds played`}
                />
            ) : (
                <div className="h-12" />
            )}
            <div className="group/figures flex justify-between gap-2 overflow-hidden px-[11px] pt-[7px] whitespace-nowrap">
                <SourceBpmField
                    key={sample.id}
                    value={sourceBpm}
                    onCommit={onSourceBpmCommit}
                    onRejectedChange={onSourceBpmRejectedChange}
                    describedBy={sourceBpmDescribedBy}
                />
                {/* A narrow player cannot hold the open editor, the key and the time, so the key steps aside. */}
                <div className="@max-[188px]:group-has-[input]/figures:sr-only">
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
