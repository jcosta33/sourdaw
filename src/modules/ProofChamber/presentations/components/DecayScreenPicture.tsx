import { type ReactElement } from 'react';

import {
    areaPath,
    DECAY_SCREEN_HEIGHT,
    decayLevelLabels,
    decayShade,
    linePath,
    measuredCurve,
    topCurve,
    type DecayPlot,
    type DecayPoint,
    type DecayScreenContent,
} from './decayScreenGeometry';

const SHADE_LEVELS_DB = [60, 55, 50, 45, 40, 35, 30, 25, 20, 15, 10, 5];
const LINE_LEVELS_DB = [50, 40, 30, 20, 10];
const ALL_FREQUENCY_LABELS = [
    [20, '20'],
    [50, '50'],
    [100, '100'],
    [200, '200'],
    [500, '500'],
    [1000, '1k'],
    [2000, '2k'],
    [5000, '5k'],
    [10_000, '10k'],
    [20_000, '20 kHz'],
] as const;
const FEW_FREQUENCY_LABELS = ALL_FREQUENCY_LABELS.filter(([hz]) => [20, 100, 1000, 20_000].includes(hz));

type PictureProps = { plot: DecayPlot; content: DecayScreenContent };

const DecayTail = ({ plot, content }: PictureProps): ReactElement | null => {
    const top = topCurve(content, plot);
    if (!top) {
        return null;
    }
    if (content.kind !== 'decays') {
        // Neither falls with frequency, so the whole tail takes one shade.
        const shade = decayShade(content.kind === 'reverse' ? 30 : 20);
        return (
            <>
                <path d={areaPath(plot, top)} style={{ fill: shade }} className="forced-colors:hidden" />
                <path
                    d={linePath(plot, top)}
                    fill="none"
                    className="stroke-part-orange forced-colors:stroke-[CanvasText]"
                    strokeWidth={1.6}
                />
            </>
        );
    }
    return (
        <>
            {SHADE_LEVELS_DB.map((levelDb) => (
                <path
                    key={levelDb}
                    d={areaPath(plot, measuredCurve(content.bands, levelDb))}
                    style={{ fill: decayShade(levelDb - 2.5) }}
                    className="forced-colors:hidden"
                />
            ))}
            {LINE_LEVELS_DB.map((levelDb) => (
                <path
                    key={levelDb}
                    d={linePath(plot, measuredCurve(content.bands, levelDb))}
                    fill="none"
                    className="stroke-text-primary/17"
                />
            ))}
            {decayLevelLabels(plot, content.bands).map(({ levelDb, x, y }) => (
                <text
                    key={levelDb}
                    x={x}
                    y={y + 4}
                    textAnchor="middle"
                    className="fill-text-primary normal-nums forced-colors:fill-[CanvasText] forced-colors:stroke-[Canvas]!"
                    style={{ stroke: decayShade(levelDb), strokeWidth: 7, paintOrder: 'stroke' }}
                >
                    −{levelDb} dB
                </text>
            ))}
            <path
                d={linePath(plot, top)}
                fill="none"
                className="stroke-part-orange forced-colors:stroke-[CanvasText]"
                strokeWidth={1.6}
                strokeLinejoin="round"
            />
        </>
    );
};

const DecayAxes = ({ plot }: { plot: DecayPlot }): ReactElement => {
    const frequencies = plot.width < 600 ? FEW_FREQUENCY_LABELS : ALL_FREQUENCY_LABELS;
    const ticks = [0, 1, 2, 3, 4].map((quarter) => Number(((plot.maxSeconds * quarter) / 4).toFixed(2)));
    return (
        <>
            {ticks.map((seconds) => (
                <text key={seconds} x={plot.left - 10} y={plot.y(seconds) + 4} textAnchor="end">
                    {seconds === plot.maxSeconds ? `${seconds} s` : seconds}
                </text>
            ))}
            {frequencies.map(([hz, label]) => (
                <text key={hz} x={plot.x(hz)} y={268} textAnchor="middle">
                    {label}
                </text>
            ))}
        </>
    );
};

/** The drawn tail at the measured width, so that neither text nor points are ever stretched. */
export const DecayScreenPicture = ({
    plot,
    content,
    points,
}: PictureProps & { points: readonly DecayPoint[] }): ReactElement => (
    <svg
        aria-hidden="true"
        width={plot.width}
        height={DECAY_SCREEN_HEIGHT}
        viewBox={`0 0 ${plot.width} ${DECAY_SCREEN_HEIGHT}`}
        className="pointer-events-none absolute top-0 left-0 fill-text-secondary forced-colors:fill-[CanvasText] text-[11px] font-medium tabular-nums"
    >
        {[1, 2, 3, 4].map((quarter) => (
            <path
                key={quarter}
                d={`M${plot.left} ${plot.y((plot.maxSeconds * quarter) / 4)}H${plot.right}`}
                className="stroke-text-primary/6"
            />
        ))}
        <DecayTail plot={plot} content={content} />
        <DecayAxes plot={plot} />
        {plot.width < 420
            ? null
            : points.map((point) => (
                  <text
                      key={point.label}
                      x={point.x}
                      y={point.labelY}
                      textAnchor="middle"
                      className="stroke-card-floor forced-colors:stroke-[Canvas]"
                      strokeWidth={3}
                      paintOrder="stroke"
                  >
                      {point.label}
                      <tspan dx={4} className="fill-text-primary forced-colors:fill-[CanvasText]">
                          {point.value.toFixed(2)}×
                      </tspan>
                  </text>
              ))}
    </svg>
);
