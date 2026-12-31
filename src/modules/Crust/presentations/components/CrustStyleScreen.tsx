import { type ReactElement } from 'react';

import { crustGainDb, crustHitFrame, type CrustHitRun, crustRecoveryMs } from '../helpers/crustHitRun';
import { CRUST_GRID_CLASS_NAME } from '../helpers/crustScreenInk';
import { type CrustStyleRun, type CrustStyleRuns } from '../helpers/crustStyleRuns';

import { CrustScreen } from './CrustScreen';

const STYLE_SCREEN_SIZE = { width: 366, height: 148 };

const FIRST_MS = -50;
const LAST_MS = 400;
const PLOT_LEFT = 38;
const PX_PER_DB = 15;
const TOP = 20;
const BOTTOM = TOP + 6 * PX_PER_DB;
const LEVELS_DB = [0, -3, -6];
const TIMES_MS = [0, 100, 200, 300, 400];
const LEGEND_ROW = 16;

const timeX = (width: number, ms: number): number =>
    PLOT_LEFT + ((ms - FIRST_MS) * (width - 16 - PLOT_LEFT)) / (LAST_MS - FIRST_MS);

const levelY = (db: number): number => TOP - db * PX_PER_DB;

function recoveryName(run: CrustHitRun): string {
    const ms = crustRecoveryMs(run);
    return ms === null ? 'over 1 s' : `${ms} ms`;
}

/** The gain at the hit's place, from a little before the hit's end until well after it. */
function curvePath(width: number, run: CrustHitRun): string {
    const points = Array.from({ length: LAST_MS - FIRST_MS + 1 }, (_, index) => {
        const ms = FIRST_MS + index;
        const db = crustGainDb(run, crustHitFrame(run, ms), run.hitResponses);

        return `${timeX(width, ms).toFixed(1)} ${levelY(db).toFixed(1)}`;
    });

    return `M${points.join('L')}`;
}

const Grid = ({ width }: { width: number }): ReactElement => (
    <>
        {LEVELS_DB.map((db) => (
            <g key={db}>
                <path d={`M${PLOT_LEFT} ${levelY(db)}H${width - 16}`} className={CRUST_GRID_CLASS_NAME} />
                <text x={30} y={levelY(db) + 4} textAnchor="end">
                    {db === 0 ? '0' : `−${-db}`}
                </text>
            </g>
        ))}
        {TIMES_MS.map((ms) => (
            <g key={ms}>
                <path d={`M${timeX(width, ms)} ${TOP}V${BOTTOM}`} className={CRUST_GRID_CLASS_NAME} />
                <text x={timeX(width, ms)} y={134} textAnchor={ms === LAST_MS ? 'end' : 'middle'}>
                    {ms === LAST_MS ? `${ms} ms` : ms}
                </text>
            </g>
        ))}
    </>
);

/** One run's name and the time it takes to let go. */
const LegendRow = ({
    style,
    isChosen,
    width,
    y,
}: {
    style: CrustStyleRun;
    isChosen: boolean;
    width: number;
    y: number;
}): ReactElement => (
    <g
        data-slot="recovery"
        data-chosen={isChosen}
        className={isChosen ? 'fill-screen-reduction forced-colors:fill-[Highlight]' : undefined}
    >
        <text x={width - 140} y={y}>
            {style.name}
        </text>
        <text
            x={width - 22}
            y={y}
            textAnchor="end"
            className={isChosen ? undefined : 'fill-text-primary forced-colors:fill-[CanvasText]'}
        >
            {recoveryName(style.run)}
        </text>
    </g>
);

/** The legend over the curves, on a plate of the screen's own colour so its figures stay readable. */
const Legend = ({ width, styles }: { width: number; styles: CrustStyleRuns }): ReactElement => {
    const firstY = 102 - (styles.runs.length - 1) * LEGEND_ROW;

    return (
        <>
            <rect
                x={width - 146}
                y={firstY - 13}
                width={130}
                height={styles.runs.length * LEGEND_ROW + 4}
                rx={2}
                className="fill-screen forced-colors:fill-[Canvas]"
            />
            {styles.runs.map((style, index) => (
                <LegendRow
                    key={style.algorithm}
                    style={style}
                    isChosen={style === styles.chosen}
                    width={width}
                    y={firstY + index * LEGEND_ROW}
                />
            ))}
        </>
    );
};

/** How each style lets go after the hit, the running one filled in with what it takes. */
export const CrustStyleScreen = ({ styles }: { styles: CrustStyleRuns }): ReactElement => {
    const times = styles.runs.map((style) => `${style.name} ${recoveryName(style.run)}`);

    return (
        <CrustScreen
            label={`How each style lets go after the hit: ${times.join(', ')}`}
            role="img"
            fallback={STYLE_SCREEN_SIZE}
            className="h-[148px]"
        >
            {({ width }) => {
                const chosen = curvePath(width, styles.chosen.run);

                return (
                    <>
                        <Grid width={width} />
                        {styles.runs
                            .filter((style) => style !== styles.chosen)
                            .map((style) => (
                                <path
                                    key={style.algorithm}
                                    data-slot="recovery-curve"
                                    d={curvePath(width, style.run)}
                                    fill="none"
                                    strokeWidth={1.2}
                                    className="stroke-choice-idle forced-colors:stroke-[CanvasText] forced-colors:[stroke-dasharray:3_3]"
                                />
                            ))}
                        <path
                            d={`${chosen}V${TOP}H${PLOT_LEFT}Z`}
                            fillOpacity={0.24}
                            className="fill-screen-reduction forced-colors:fill-none"
                        />
                        <Legend width={width} styles={styles} />
                        <path
                            data-slot="recovery-curve"
                            data-chosen
                            d={chosen}
                            fill="none"
                            strokeWidth={1.8}
                            className="stroke-screen-reduction forced-colors:stroke-[Highlight]"
                        />
                    </>
                );
            }}
        </CrustScreen>
    );
};
