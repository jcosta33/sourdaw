import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { type CrustPatch } from '../../models/CrustPatch';
import { crustCrossoverFrequencies } from '../helpers/crustCrossoverFrequencies';

const LOWEST_HZ = 20;
const HIGHEST_HZ = 20_000;
/** Past this point of the scale a crossover's name goes to the left of its line, to stay on the screen. */
const NAME_FLIPS_PERCENT = 88;

/** A crowded mark keeps its line on a narrow screen and drops its figure. */
const SCALE_MARKS: readonly { hz: number; label: string; crowded: boolean }[] = [
    { hz: LOWEST_HZ, label: '20 Hz', crowded: false },
    { hz: 50, label: '50', crowded: true },
    { hz: 100, label: '100', crowded: false },
    { hz: 200, label: '200', crowded: true },
    { hz: 500, label: '500', crowded: true },
    { hz: 1_000, label: '1 k', crowded: false },
    { hz: 2_000, label: '2 k', crowded: true },
    { hz: 5_000, label: '5 k', crowded: true },
    { hz: 10_000, label: '10 k', crowded: true },
    { hz: HIGHEST_HZ, label: '20 k', crowded: false },
];

const BAND_NAMES: Record<CrustPatch['multiBand'], string> = {
    wideband: 'One band',
    '3band': '3 bands',
    '5band': '5 bands',
};

const scalePercent = (hz: number): number => (Math.log(hz / LOWEST_HZ) / Math.log(HIGHEST_HZ / LOWEST_HZ)) * 100;

const frequencyName = (hz: number): string =>
    hz >= 1_000 ? `${Number((hz / 1_000).toFixed(2))} kHz` : `${Math.round(hz)} Hz`;

function describeBands(multiBand: CrustPatch['multiBand'], splits: readonly number[]): string {
    const names = splits.map(frequencyName);
    const last = names.pop();

    if (last === undefined) {
        return `${BAND_NAMES[multiBand]} from 20 Hz to 20 kHz`;
    }
    return `${BAND_NAMES[multiBand]}, split at ${names.join(', ')} and ${last}`;
}

/** A mark at either end of the scale reads inward, and the rest are centred on their lines. */
function figureAlignment(hz: number): string | undefined {
    if (hz === LOWEST_HZ) {
        return undefined;
    }
    return hz === HIGHEST_HZ ? '-translate-x-full' : '-translate-x-1/2';
}

/** The faint line at each mark of the scale, and its figure along the foot. */
const FrequencyScale = (): ReactElement => (
    <>
        {SCALE_MARKS.map((mark) => (
            <div
                key={mark.hz}
                data-slot="scale-line"
                className="absolute top-0 bottom-5 border-l border-screen-grid forced-colors:border-dashed"
                style={{ left: `${scalePercent(mark.hz)}%` }}
            />
        ))}
        {SCALE_MARKS.map((mark) => (
            <span
                key={mark.hz}
                className={cn(
                    'absolute bottom-1 whitespace-nowrap',
                    figureAlignment(mark.hz),
                    mark.crowded && 'hidden @[23rem]:block'
                )}
                style={{ left: `${scalePercent(mark.hz)}%` }}
            >
                {mark.label}
            </span>
        ))}
    </>
);

const CrossoverLine = ({ hz }: { hz: number }): ReactElement => {
    const percent = scalePercent(hz);

    return (
        <div
            data-slot="crossover-line"
            className="absolute top-0 bottom-5 border-l border-screen-label forced-colors:border-l-2"
            style={{ left: `${percent}%` }}
        >
            <span
                className={cn(
                    'absolute top-1.5 whitespace-nowrap',
                    percent > NAME_FLIPS_PERCENT ? 'right-1.5' : 'left-1.5'
                )}
            >
                {frequencyName(hz)}
            </span>
        </div>
    );
};

/** Where the signal is split into bands, on a logarithmic frequency scale. */
export const CrustBandsDisplay = ({
    multiBand,
    crossover1,
    crossover2,
}: Pick<CrustPatch, 'multiBand' | 'crossover1' | 'crossover2'>): ReactElement => {
    // This display is told no sample rate, so none limits its top split.
    const splits = crustCrossoverFrequencies({ multiBand, crossover1, crossover2 }, Number.POSITIVE_INFINITY);

    return (
        <div
            role="img"
            aria-label={describeBands(multiBand, splits)}
            className={cn('daw-screen @container relative h-full rounded-[3px]', FORCED_EDGE_CLASS_NAME)}
        >
            {/* Forced colours replace a background and keep a border, so every line here is a border. */}
            <div className="absolute inset-x-2 inset-y-px font-display text-[11px] leading-[13px] text-screen-label">
                <FrequencyScale />
                {/* Two splits can fall on one frequency, which needs one line. */}
                {Array.from(new Set(splits)).map((hz) => (
                    <CrossoverLine key={hz} hz={hz} />
                ))}
            </div>
        </div>
    );
};
