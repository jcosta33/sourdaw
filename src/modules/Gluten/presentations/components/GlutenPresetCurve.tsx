import { type ReactElement } from 'react';

import { type GlutenCurveSettings, glutenMakeupDb, glutenOutputDb } from '../helpers/glutenTransferCurve';

const WIDTH = 40;
const HEIGHT = 20;
/** Both axes, in dB. They start higher than the big curve's, so the presets' bends fill more of the drawing. */
const MIN_DB = -36;
const MAX_DB = 0;
const STEP_DB = 0.5;

const LEVELS = Array.from({ length: (MAX_DB - MIN_DB) / STEP_DB + 1 }, (_, index) => MIN_DB + index * STEP_DB);

function point(levelDb: number, outputDb: number): string {
    const x = (WIDTH * (levelDb - MIN_DB)) / (MAX_DB - MIN_DB);
    const y = HEIGHT - (HEIGHT * (outputDb - MIN_DB)) / (MAX_DB - MIN_DB);

    return `${x.toFixed(2)} ${y.toFixed(2)}`;
}

function curvePaths(settings: GlutenCurveSettings): { line: string; wedge: string } {
    const makeupDb = glutenMakeupDb(settings);
    const samples = LEVELS.map((level) => ({
        level,
        output: Math.max(MIN_DB, glutenOutputDb(level, settings, makeupDb)),
    }));

    const line = samples.map(({ level, output }) => point(level, output));
    // Out along the 1:1 line and back along the curve, which closes on itself wherever nothing is taken away.
    const straight = samples.map(({ level }) => point(level, level));
    const under = samples.map(({ level, output }) => point(level, Math.min(level, output))).reverse();

    return { line: `M${line.join('L')}`, wedge: `M${[...straight, ...under].join('L')}Z` };
}

/** A preset's curve at a glance: the line, and the wedge it takes off the straight 1:1 line. */
export const GlutenPresetCurve = ({ patch }: { patch: GlutenCurveSettings }): ReactElement => {
    const { line, wedge } = curvePaths(patch);

    return (
        <svg
            aria-hidden="true"
            width={WIDTH}
            height={HEIGHT}
            viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
            // A line along an edge keeps its full width.
            className="ml-auto shrink-0 overflow-visible"
        >
            <path
                data-slot="preset-curve-wedge"
                d={wedge}
                fillOpacity={0.2}
                className="fill-device-gluten forced-colors:fill-none"
            />
            <path
                data-slot="preset-curve-line"
                d={line}
                fill="none"
                vectorEffect="non-scaling-stroke"
                strokeWidth={1.2}
                strokeLinejoin="round"
                className="stroke-device-gluten forced-colors:stroke-[CanvasText]"
            />
        </svg>
    );
};
