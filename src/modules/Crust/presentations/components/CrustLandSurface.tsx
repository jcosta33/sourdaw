import { type ReactElement, useId } from 'react';

import { type CrustComplex, crustBandResponses } from '../helpers/crustBandResponses';
import { crustGainDb, crustHitFrame, type CrustHitRun } from '../helpers/crustHitRun';
import {
    CRUST_LAND_MARGIN,
    CRUST_LAND_SPAN_MS,
    crustBandSpans,
    type CrustLandLayout,
    crustLandPoint,
    type CrustLandRow,
    crustLandRows,
    crustLandX,
    crustLinePath,
    type CrustPoint,
} from '../helpers/crustLandGeometry';
import { crustBandColour } from '../helpers/crustPictureLabels';
import { CRUST_LINE_CLASS_NAME, CRUST_SPLIT_CLASS_NAME, CRUST_TICK_CLASS_NAME } from '../helpers/crustScreenInk';

const SPLIT_POINTS = 41;
const TIME_MARKS_MS = [0, 100, 200, 400];
const FAR_TIME_MARKS_MS = [200, 400];
const NARROW_LAND_WIDTH = 420;
const LEVEL_MARKS: readonly { dropDb: number; label: string }[] = [
    { dropDb: 0, label: '0 dB' },
    { dropDb: 6, label: '−6' },
];

type LandColumn = { x: number; response: CrustComplex[] };

type PaintStop = { offset: number; colour: string };

/** The bands' colours across the scale, each at the middle of its stretch. */
function washStops(layout: CrustLandLayout, splitsHz: readonly number[]): PaintStop[] {
    const spans = crustBandSpans(layout, splitsHz);
    const width = layout.width - 2 * CRUST_LAND_MARGIN;

    return spans.map(([from, to], band) => ({
        offset: ((from + to) / 2 - CRUST_LAND_MARGIN) / width,
        colour: crustBandColour(band, spans.length),
    }));
}

/** One row's two gradients: amber towards the depth of its dip, and the bands' colours across it. */
const RowPaint = ({
    layout,
    row,
    id,
    stops,
}: {
    layout: CrustLandLayout;
    row: CrustLandRow;
    id: string;
    stops: readonly PaintStop[];
}): ReactElement => {
    const [, level] = crustLandPoint(layout, 0, 0, row.ms);
    const [left] = crustLandPoint(layout, CRUST_LAND_MARGIN, 0, row.ms);
    const [right] = crustLandPoint(layout, layout.width - CRUST_LAND_MARGIN, 0, row.ms);

    return (
        <>
            <linearGradient
                id={`${id}-tint`}
                gradientUnits="userSpaceOnUse"
                x1={0}
                x2={0}
                y1={level + 3 * layout.scale * row.near}
                y2={level + 38 * layout.scale * row.near}
            >
                <stop stopColor="var(--color-device-crust)" />
                <stop offset={1} stopColor="var(--color-screen-reduction)" />
            </linearGradient>
            <linearGradient id={`${id}-wash`} gradientUnits="userSpaceOnUse" x1={left} x2={right}>
                {stops.map((stop) => (
                    <stop key={stop.colour} offset={stop.offset} stopColor={stop.colour} />
                ))}
            </linearGradient>
        </>
    );
};

/** The gain over frequency at each moment, back to front, so that a nearer row lies over a farther one. */
const LandRows = ({
    layout,
    run,
    columns,
}: {
    layout: CrustLandLayout;
    run: CrustHitRun;
    columns: readonly LandColumn[];
}): ReactElement => {
    const id = useId().replaceAll(/[^\w-]/g, '');
    const stops = washStops(layout, run.splitsHz);
    const rows = crustLandRows().map((row, index) => {
        const frame = crustHitFrame(run, row.ms);
        const points = columns.map((column) =>
            crustLandPoint(layout, column.x, -crustGainDb(run, frame, column.response), row.ms)
        );

        return { ...row, id: `${id}-${index}`, points };
    });

    return (
        <g data-slot="land-rows">
            <defs>
                {rows.map((row) => (
                    <RowPaint key={row.id} layout={layout} row={row} id={row.id} stops={stops} />
                ))}
            </defs>
            {rows.map((row, index) => {
                const line = crustLinePath(row.points);
                const behind = rows[index - 1];

                let band: string | null = null;
                if (behind !== undefined) {
                    band = `${line}L${crustLinePath(behind.points.toReversed()).slice(1)}Z`;
                }

                return (
                    <g key={row.id}>
                        {band === null ? null : (
                            <path
                                d={band}
                                fill={`url(#${row.id}-tint)`}
                                opacity={row.tintStrength}
                                className="forced-colors:fill-none"
                            />
                        )}
                        <path
                            data-slot="land-row"
                            d={line}
                            fill="none"
                            stroke={`url(#${row.id}-wash)`}
                            strokeWidth={0.7 + 0.7 * row.near ** 2}
                            opacity={row.lineStrength}
                            className={CRUST_LINE_CLASS_NAME}
                        />
                    </g>
                );
            })}
        </g>
    );
};

/** Each split, over the land and down its front to where the bands begin. The bands draw the rest over their fills. */
const SplitLines = ({
    layout,
    run,
    splitsHz,
}: {
    layout: CrustLandLayout;
    run: CrustHitRun;
    splitsHz: readonly number[];
}): ReactElement => (
    <>
        {splitsHz.map((hz) => {
            const x = crustLandX(layout, hz);
            const response = crustBandResponses(run.splitsHz, run.sampleRate, hz);
            const pointAt = (ms: number): CrustPoint =>
                crustLandPoint(layout, x, -crustGainDb(run, crustHitFrame(run, ms), response), ms);

            const step = CRUST_LAND_SPAN_MS / (SPLIT_POINTS - 1);
            const along = Array.from({ length: SPLIT_POINTS }, (_, index) => pointAt(index * step));
            const [, front] = pointAt(0);

            return (
                <path
                    key={hz}
                    data-slot="split-line"
                    d={`${crustLinePath(along)}M${x.toFixed(1)} ${front.toFixed(1)}V${layout.bandTop}`}
                    fill="none"
                    className={CRUST_SPLIT_CLASS_NAME}
                />
            );
        })}
    </>
);

/** On a narrow picture the far time labels would run into the final-stage readout, so only their ticks stay. */
function labelsTimeMark(ms: number, width: number): boolean {
    const isFar = FAR_TIME_MARKS_MS.includes(ms);

    return !isFar || width >= NARROW_LAND_WIDTH;
}

/** The times at the right edge and the levels at the left edge. */
const EdgeMarks = ({ layout }: { layout: CrustLandLayout }): ReactElement => (
    <>
        {TIME_MARKS_MS.map((ms) => {
            const [x, y] = crustLandPoint(layout, layout.width - CRUST_LAND_MARGIN, 0, ms);
            const label = labelsTimeMark(ms, layout.width);

            return (
                <g key={ms}>
                    <path d={`M${x + 5} ${y}h5`} className={CRUST_TICK_CLASS_NAME} />
                    {label ? (
                        <text x={x + 15} y={y + 4}>
                            {ms === 0 ? '0' : `${ms} ms`}
                        </text>
                    ) : null}
                </g>
            );
        })}
        {LEVEL_MARKS.map((mark) => {
            const [x, y] = crustLandPoint(layout, CRUST_LAND_MARGIN, mark.dropDb, 0);

            return (
                <g key={mark.label}>
                    <path d={`M${x - 10} ${y}h5`} className={CRUST_TICK_CLASS_NAME} />
                    <text x={x - 15} y={y + 4} textAnchor="end">
                        {mark.label}
                    </text>
                </g>
            );
        })}
    </>
);

/** The hit's gain over frequency and time, drawn in depth: frequency across, time into the picture, level down. */
export const CrustLandSurface = ({
    layout,
    run,
    columns,
    splitsHz,
}: {
    layout: CrustLandLayout;
    run: CrustHitRun;
    columns: readonly LandColumn[];
    /** The splits that lie on the scale, each once. */
    splitsHz: readonly number[];
}): ReactElement => (
    <>
        <LandRows layout={layout} run={run} columns={columns} />
        <SplitLines layout={layout} run={run} splitsHz={splitsHz} />
        <EdgeMarks layout={layout} />
    </>
);
