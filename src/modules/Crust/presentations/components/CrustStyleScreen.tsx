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
/** Room for the longest style name beside the longest time. */
const LEGEND_WIDTH = 118;
const LEGEND_INSET = 12;
const LEGEND_GAP = 8;
/** How far apart two time labels must stand for the last one, which reads leftwards, to clear the one before. */
const TIME_LABEL_ROOM = 48;

/** The legend has a column of its own, so nothing the plot draws can run through its words. */
const legendLeft = (width: number): number => width - LEGEND_INSET - LEGEND_WIDTH;

const plotRight = (width: number): number => legendLeft(width) - LEGEND_GAP;

const timeX = (width: number, ms: number): number =>
    PLOT_LEFT + ((ms - FIRST_MS) * (plotRight(width) - PLOT_LEFT)) / (LAST_MS - FIRST_MS);

/** The times that are named, far enough apart to read. The grid keeps every line. */
function labelledTimes(width: number): number[] {
    const pxPerMs = (plotRight(width) - PLOT_LEFT) / (LAST_MS - FIRST_MS);
    const step = [100, 200].find((ms) => ms * pxPerMs >= TIME_LABEL_ROOM) ?? LAST_MS;

    return TIMES_MS.filter((ms) => ms % step === 0);
}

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
                <path d={`M${PLOT_LEFT} ${levelY(db)}H${plotRight(width)}`} className={CRUST_GRID_CLASS_NAME} />
                <text x={30} y={levelY(db) + 4} textAnchor="end">
                    {db === 0 ? '0' : `−${-db}`}
                </text>
            </g>
        ))}
        {TIMES_MS.map((ms) => (
            <path key={ms} d={`M${timeX(width, ms)} ${TOP}V${BOTTOM}`} className={CRUST_GRID_CLASS_NAME} />
        ))}
        {labelledTimes(width).map((ms) => (
            <text
                key={ms}
                data-slot="time-label"
                x={timeX(width, ms)}
                y={134}
                textAnchor={ms === LAST_MS ? 'end' : 'middle'}
            >
                {ms === LAST_MS ? `${ms} ms` : ms}
            </text>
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
        <text x={legendLeft(width)} y={y}>
            {style.name}
        </text>
        <text
            x={width - LEGEND_INSET}
            y={y}
            textAnchor="end"
            className={isChosen ? undefined : 'fill-text-primary forced-colors:fill-[CanvasText]'}
        >
            {recoveryName(style.run)}
        </text>
    </g>
);

const legendY = (rows: number, index: number): number => 102 - (rows - 1 - index) * LEGEND_ROW;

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
                        <path
                            data-slot="recovery-curve"
                            data-chosen
                            d={chosen}
                            fill="none"
                            strokeWidth={1.8}
                            className="stroke-screen-reduction forced-colors:stroke-[Highlight]"
                        />
                        {styles.runs.map((style, index) => (
                            <LegendRow
                                key={style.algorithm}
                                style={style}
                                isChosen={style === styles.chosen}
                                width={width}
                                y={legendY(styles.runs.length, index)}
                            />
                        ))}
                    </>
                );
            }}
        </CrustScreen>
    );
};
