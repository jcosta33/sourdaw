import { type ReactElement } from 'react';

import { type CrustPatch, effectiveCrustOutputBitDepth } from '../../models/CrustPatch';
import { CRUST_BIT_DEPTHS, type CrustDitherBar, crustDitherFade, crustDitherNoiseDb } from '../helpers/crustDitherFade';
import { crustClearFigures } from '../helpers/crustPictureLabels';
import { CRUST_GRID_CLASS_NAME } from '../helpers/crustScreenInk';

import { CrustScreen } from './CrustScreen';

const DITHER_SCREEN_SIZE = { width: 426, height: 110 };

/** A bar this quiet has no height. */
const SILENT_DB = -210;
const HALF_HEIGHT = 37;
const MIDDLE = 46;
const PLOT_LEFT = 14;
const BAR_WIDTH = 2;
const LEVELS_DB = [0, -50, -100, -150, -200];
/** The order the levels are named in: the two ends first, so that a narrow scale keeps them. */
const NAMED_FIRST_DB = [0, -200, -100, -50, -150];

const levelX = (width: number, db: number): number => PLOT_LEFT - (db * (width - 154)) / 200;

const halfHeight = (db: number): number => ((db - SILENT_DB) / -SILENT_DB) * HALF_HEIGHT;

const noiseFigure = (db: number): string => `−${Math.round(-db)} dB`;

/** The first figure needs no sign, and the last one carries the unit for them all. */
function levelLabel(db: number): string {
    if (db === 0) {
        return '0';
    }
    return db === -200 ? `−${-db} dB` : `−${-db}`;
}

const barPath = (x: number, y: number, height: number): string =>
    `M${x.toFixed(1)} ${y.toFixed(1)}h${BAR_WIDTH}v${height.toFixed(1)}h-${BAR_WIDTH}Z`;

/** The tone's own height in one path, and the noise that stands above and below it in another. */
function fadePaths(width: number, bars: readonly CrustDitherBar[]): { tone: string; noise: string } {
    const tone = bars.map((bar) => {
        const half = halfHeight(bar.toneDb);
        return barPath(levelX(width, bar.inputDb), MIDDLE - half, 2 * half);
    });
    const noise = bars
        .filter((bar) => bar.outputDb > bar.toneDb)
        .map((bar) => {
            const x = levelX(width, bar.inputDb);
            const inner = halfHeight(bar.toneDb);
            const outer = halfHeight(bar.outputDb);

            return `${barPath(x, MIDDLE - outer, outer - inner)}${barPath(x, MIDDLE + inner, outer - inner)}`;
        });

    return { tone: tone.join(''), noise: noise.join('') };
}

/** A line at every level, and a name under each that has room for one. */
const Scale = ({ width }: { width: number }): ReactElement => {
    const wanted = NAMED_FIRST_DB.map((db) => ({ db, x: levelX(width, db), y: 99 }));
    const labels = crustClearFigures(wanted).toSorted((first, second) => second.db - first.db);

    return (
        <>
            {LEVELS_DB.map((db) => (
                <path key={db} d={`M${levelX(width, db) + 0.5} 8V84`} className={CRUST_GRID_CLASS_NAME} />
            ))}
            {labels.map(({ db, x, y }) => (
                <text key={db} data-slot="level-label" x={x} y={y} textAnchor={db === 0 ? 'start' : 'middle'}>
                    {levelLabel(db)}
                </text>
            ))}
        </>
    );
};

/** The noise each word length leaves in silence, the running one lit. */
const NoiseTable = ({
    width,
    figures,
    chosen,
}: {
    width: number;
    figures: readonly { depth: number; db: number }[];
    chosen: number | null;
}): ReactElement => (
    <>
        <text x={width - 104} y={26}>
            Noise
        </text>
        {figures.map(({ depth, db }, index) => (
            <g
                key={depth}
                data-slot="noise-floor"
                data-chosen={depth === chosen}
                className={depth === chosen ? 'fill-screen-reduction forced-colors:fill-[Highlight]' : undefined}
            >
                <text x={width - 104} y={48 + index * 17}>
                    {depth}-bit
                </text>
                <text x={width - 14} y={48 + index * 17} textAnchor="end">
                    {noiseFigure(db)}
                </text>
            </g>
        ))}
    </>
);

/** A tone fading from full scale to silence through the dither, so the noise it ends in can be seen. */
export const CrustDitherScreen = ({
    dither,
    outputBitDepth,
    sampleRate,
}: Pick<CrustPatch, 'dither' | 'outputBitDepth'> & { sampleRate: number }): ReactElement => {
    const bars = crustDitherFade({ dither, outputBitDepth }, sampleRate);
    const figures = CRUST_BIT_DEPTHS.map((depth) => ({ depth, db: crustDitherNoiseDb(depth, sampleRate) }));

    const chosen = dither === 'off' ? null : effectiveCrustOutputBitDepth(dither, outputBitDepth);
    const ending =
        chosen === null ? 'to silence with no dither, which adds no noise' : `into the noise of a ${chosen}-bit output`;
    const floors = figures.map(({ depth, db }) => `${depth}-bit ${noiseFigure(db)}`);
    const label = `A tone fading ${ending}. Dither noise: ${floors.join(', ')}`;

    return (
        <CrustScreen label={label} role="img" fallback={DITHER_SCREEN_SIZE} className="h-[110px]">
            {({ width }) => {
                const paths = fadePaths(width, bars);

                return (
                    <>
                        <Scale width={width} />
                        <path
                            data-slot="fade-tone"
                            d={paths.tone}
                            fill="var(--color-part-lavender)"
                            opacity={0.8}
                            className="forced-colors:fill-[CanvasText]"
                        />
                        <path
                            data-slot="fade-noise"
                            d={paths.noise}
                            className="fill-screen-reduction forced-colors:fill-[Highlight]"
                        />
                        <NoiseTable width={width} figures={figures} chosen={chosen} />
                    </>
                );
            }}
        </CrustScreen>
    );
};
