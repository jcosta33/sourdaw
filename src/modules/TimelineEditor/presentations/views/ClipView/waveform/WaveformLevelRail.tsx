import { type ReactElement } from 'react';

import { FULL_LEVEL_SHARE, resolveWaveformLayout } from '../../../renderers/waveform/waveformLayout';

const MINUS_12_MIN_WAVE_HEIGHT = 120;

type WaveformLevelRailProps = {
    height: number;
    /** Null when the clip is not in the project. */
    clipGain: number | null;
};

const formatClipGain = (gain: number): string => {
    if (!(gain > 0)) {
        return '−∞ dB';
    }
    const tenths = Math.round(200 * Math.log10(gain)) / 10;
    if (tenths < 0) {
        return `−${Math.abs(tenths).toFixed(1)} dB`;
    }
    if (tenths > 0) {
        return `+${tenths.toFixed(1)} dB`;
    }
    return '0.0 dB';
};

const levelLabels = (waveHeight: number): { key: string; text: string; top: number }[] => {
    const levels = [
        { db: 0, text: '0 dB' },
        { db: -6, text: '−6' },
    ];
    if (waveHeight >= MINUS_12_MIN_WAVE_HEIGHT) {
        levels.push({ db: -12, text: '−12' });
    }

    return levels.flatMap(({ db, text }) => {
        const offset = 50 * FULL_LEVEL_SHARE * 10 ** (db / 20);
        return [
            { key: `${text} above`, text, top: 50 - offset },
            { key: `${text} below`, text, top: 50 + offset },
        ];
    });
};

export const WaveformLevelRail = ({ height, clipGain }: WaveformLevelRailProps): ReactElement => {
    const layout = resolveWaveformLayout(height);

    return (
        // As tall as the canvas, so a visible scrollbar below it does not move the labels off their levels.
        <div
            className="flex w-[66px] shrink-0 flex-col self-start overflow-hidden border-r border-[var(--color-piano-roll-gap)] bg-[var(--color-piano-roll-rail)] text-[11px] leading-none text-[var(--color-text-secondary)]"
            style={{ height }}
        >
            <div aria-hidden="true" className="h-[18px] shrink-0 bg-[var(--color-piano-roll-ruler,#080707)]" />
            <div aria-hidden="true" className="relative min-h-0 flex-1">
                {levelLabels(layout.waveHeight).map((label) => (
                    <span
                        key={label.key}
                        className="absolute right-[5px] -translate-y-1/2"
                        style={{ top: `${label.top}%` }}
                    >
                        {label.text}
                    </span>
                ))}
            </div>
            {layout.gainTop !== null && clipGain !== null ? (
                <div className="flex h-[47px] shrink-0 flex-col items-start justify-between border-t border-[var(--color-piano-roll-gap)] pb-[5px] pl-[5px] pt-1 leading-[13px]">
                    <span>Gain</span>
                    <span>{formatClipGain(clipGain)}</span>
                </div>
            ) : null}
        </div>
    );
};
