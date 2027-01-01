import { type ReactElement, useId } from 'react';

import { type ProofPatch } from '../../models/ProofPatch';
import { buildSvgPolylinePath, computeBandCentres, formatDynHz } from '../helpers/proofDynamicsMath';
import {
    IMAGER_BAND_NAMES,
    IMAGER_BAND_TOKENS,
    IMAGER_SCREEN_ALERT_HEIGHT,
    IMAGER_SCREEN_HEIGHT,
    IMAGER_SCREEN_WIDTH,
    IMAGER_TRAJECTORY_HALF_COUNT,
    computeImagerWidthAtFreq,
    formatImagerFreqShort,
    formatImagerWidth,
} from '../helpers/proofImagerMath';

export type ProofImagerScreenProps = {
    patch: ProofPatch;
    crossovers: readonly [number, number, number];
    effectiveWidths: readonly [number, number, number, number];
    hasAlert: boolean;
};

const PLOT_LEFT = 58;
const PLOT_RIGHT = IMAGER_SCREEN_WIDTH - 14;
const SAMPLE_COUNT = 420;
const FREQ_SAMPLES = Array.from({ length: SAMPLE_COUNT }, (_, index) => 20 * 1000 ** (index / (SAMPLE_COUNT - 1)));
const GRID_FREQS = [50, 100, 200, 500, 1000, 2000, 5000, 10_000] as const;
const TICK_FREQS = [50, 200, 500, 2000, 5000] as const;
const CROSSOVER_KEYS = ['low', 'mid', 'high'] as const;
const PAN_STEPS = Array.from({ length: IMAGER_TRAJECTORY_HALF_COUNT * 2 + 1 }, (_, index) => ({
    lineIndex: index,
    pan: (index - IMAGER_TRAJECTORY_HALF_COUNT) / IMAGER_TRAJECTORY_HALF_COUNT,
}));

type ScreenLayout = {
    height: number;
    plotHeight: number;
    centerY: number;
    speakerHalf: number;
};

type TrajectoryPath = {
    lineIndex: number;
    d: string;
    strokeWidth: number;
    innerOpacity: number;
    outerOpacity: number;
};

function xFromFreq(freqHz: number): number {
    const ratio = Math.log10(freqHz / 20) / 3;
    return PLOT_LEFT + (PLOT_RIGHT - PLOT_LEFT) * ratio;
}

function createScreenLayout(hasAlert: boolean): ScreenLayout {
    const height = hasAlert ? IMAGER_SCREEN_ALERT_HEIGHT : IMAGER_SCREEN_HEIGHT;
    const plotHeight = height - 26;
    const centerY = plotHeight / 2 + 6;
    const speakerHalf = ((plotHeight / 2 - 26) / 2) * 1.16;
    return { height, plotHeight, centerY, speakerHalf };
}

function buildGradientStops(
    crossovers: readonly [number, number, number]
): Array<{ key: string; offset: string; color: string }> {
    const stops: Array<{ key: string; offset: string; color: string }> = [];
    const span = PLOT_RIGHT - PLOT_LEFT;

    for (let index = 0; index < crossovers.length; index += 1) {
        const freq = crossovers[index] ?? 1000;
        const lowRatio = Math.min(1, Math.max(0, (xFromFreq(freq / 1.35) - PLOT_LEFT) / span));
        const highRatio = Math.min(1, Math.max(0, (xFromFreq(freq * 1.35) - PLOT_LEFT) / span));

        stops.push({
            key: `low-${index}`,
            offset: lowRatio.toFixed(4),
            color: IMAGER_BAND_TOKENS[index] ?? IMAGER_BAND_TOKENS[0],
        });
        stops.push({
            key: `high-${index}`,
            offset: highRatio.toFixed(4),
            color: IMAGER_BAND_TOKENS[index + 1] ?? IMAGER_BAND_TOKENS[3],
        });
    }

    return stops;
}

type BuildTrajectoriesInput = {
    widthsAtSample: readonly number[];
    layout: ScreenLayout;
};

type TrajectoryResult = {
    trajectories: TrajectoryPath[];
    bodyPath: string;
};

function buildTrajectories({ widthsAtSample, layout }: BuildTrajectoriesInput): TrajectoryResult {
    const edge = (sign: number): Array<readonly [number, number]> =>
        FREQ_SAMPLES.map((freq, index) => [
            xFromFreq(freq),
            layout.centerY - sign * (widthsAtSample[index] ?? 1) * layout.speakerHalf,
        ]);

    const topEdge = edge(1);
    const bottomEdge = edge(-1).reverse();
    const bodyPath = `${buildSvgPolylinePath(topEdge)}${buildSvgPolylinePath(bottomEdge).replace('M', 'L')}Z`;

    const trajectories: TrajectoryPath[] = PAN_STEPS.map(({ lineIndex, pan }) => {
        const absPan = Math.abs(pan);
        const points = FREQ_SAMPLES.map((freq, index): readonly [number, number] => [
            xFromFreq(freq),
            layout.centerY - pan * (widthsAtSample[index] ?? 1) * layout.speakerHalf,
        ]);
        let innerOpacity = 1;
        if (absPan !== 1) {
            innerOpacity = Number((0.4 + 0.4 * absPan).toFixed(2));
        }

        return {
            lineIndex,
            d: buildSvgPolylinePath(points),
            strokeWidth: absPan === 1 ? 2 : 1,
            innerOpacity,
            outerOpacity: absPan === 1 ? 1 : 0.7,
        };
    });

    return { trajectories, bodyPath };
}

type ImagerLabelsProps = {
    layout: ScreenLayout;
    crossovers: readonly [number, number, number];
    effectiveWidths: readonly [number, number, number, number];
    autoMonoBass: boolean;
};

const ImagerScreenLabels = ({ layout, crossovers, effectiveWidths, autoMonoBass }: ImagerLabelsProps): ReactElement => {
    const centres = computeBandCentres(crossovers);
    const visibleTicks = TICK_FREQS.filter((freq) => Math.abs(Math.log10(freq / crossovers[0])) > 0.06);

    return (
        <>
            <text x={12} y={layout.centerY - layout.speakerHalf + 4}>
                Left
            </text>
            <text x={12} y={layout.centerY + 4}>
                Centre
            </text>
            <text x={12} y={layout.centerY + layout.speakerHalf + 4}>
                Right
            </text>
            {IMAGER_BAND_NAMES.map((bandName, index) => (
                <text
                    key={bandName}
                    x={xFromFreq(centres[index] ?? 1000).toFixed(1)}
                    y={18}
                    textAnchor="middle"
                    style={{ fill: 'var(--color-text-secondary)' }}
                >
                    {bandName}
                </text>
            ))}
            {IMAGER_BAND_NAMES.map((bandName, index) => (
                <text
                    key={`w-${bandName}`}
                    x={xFromFreq(centres[index] ?? 1000).toFixed(1)}
                    y={layout.plotHeight - 8}
                    textAnchor="middle"
                    style={{ fill: 'var(--color-text-primary)' }}
                >
                    {formatImagerWidth(effectiveWidths[index] ?? 1)}
                </text>
            ))}
            {visibleTicks.map((freq) => (
                <text key={freq} x={xFromFreq(freq).toFixed(1)} y={layout.height - 8} textAnchor="middle">
                    {formatImagerFreqShort(freq)}
                </text>
            ))}
            {crossovers.map((freq, index) => (
                <text
                    key={CROSSOVER_KEYS[index]}
                    x={xFromFreq(freq).toFixed(1)}
                    y={layout.height - 8}
                    textAnchor="middle"
                    style={index === 0 && autoMonoBass ? { fill: 'var(--color-text-primary)' } : undefined}
                >
                    {formatDynHz(freq)}
                </text>
            ))}
            <text x={PLOT_LEFT} y={layout.height - 8}>
                20 Hz
            </text>
            <text x={PLOT_RIGHT} y={layout.height - 8} textAnchor="end">
                20k
            </text>
        </>
    );
};

type ScreenDefsProps = {
    gradId: string;
    innerClipId: string;
    outerClipId: string;
    gradientStops: Array<{ key: string; offset: string; color: string }>;
    layout: ScreenLayout;
};

const ImagerScreenDefs = ({
    gradId,
    innerClipId,
    outerClipId,
    gradientStops,
    layout,
}: ScreenDefsProps): ReactElement => {
    const outerClipPath = [
        `M${PLOT_LEFT} 0H${PLOT_RIGHT}V${layout.centerY - layout.speakerHalf}H${PLOT_LEFT}z`,
        `M${PLOT_LEFT} ${layout.centerY + layout.speakerHalf}H${PLOT_RIGHT}V${layout.plotHeight}H${PLOT_LEFT}z`,
    ].join('');

    return (
        <defs>
            <linearGradient id={gradId} gradientUnits="userSpaceOnUse" x1={PLOT_LEFT} y1={0} x2={PLOT_RIGHT} y2={0}>
                {gradientStops.map((stop) => (
                    <stop key={stop.key} offset={stop.offset} stopColor={stop.color} />
                ))}
            </linearGradient>
            <clipPath id={innerClipId}>
                <rect
                    x={PLOT_LEFT}
                    y={layout.centerY - layout.speakerHalf}
                    width={PLOT_RIGHT - PLOT_LEFT}
                    height={2 * layout.speakerHalf}
                />
            </clipPath>
            <clipPath id={outerClipId}>
                <path d={outerClipPath} />
            </clipPath>
        </defs>
    );
};

type ImagerTrajectoryLayersProps = {
    gradId: string;
    innerClipId: string;
    outerClipId: string;
    trajectories: readonly TrajectoryPath[];
    bodyPath: string;
    speakerLinesPath: string;
    xoverLinesPath: string;
    monoTrianglePath: string;
    autoMonoBass: boolean;
};

const ImagerTrajectoryLayers = ({
    gradId,
    innerClipId,
    outerClipId,
    trajectories,
    bodyPath,
    speakerLinesPath,
    xoverLinesPath,
    monoTrianglePath,
    autoMonoBass,
}: ImagerTrajectoryLayersProps): ReactElement => (
    <g className="proof-img-ink">
        <path d={bodyPath} fill={`url(#${gradId})`} opacity="0.18" />
        <g clipPath={`url(#${innerClipId})`}>
            {trajectories.map((line) => (
                <path
                    key={line.lineIndex}
                    data-imager-line={line.lineIndex}
                    d={line.d}
                    fill="none"
                    stroke={`url(#${gradId})`}
                    strokeWidth={line.strokeWidth}
                    opacity={line.innerOpacity}
                />
            ))}
        </g>
        <g clipPath={`url(#${outerClipId})`}>
            {trajectories.map((line) => (
                <path
                    key={`over-${line.lineIndex}`}
                    d={line.d}
                    fill="none"
                    stroke="var(--proof-over)"
                    strokeWidth={line.strokeWidth}
                    opacity={line.outerOpacity}
                />
            ))}
        </g>
        <path d={speakerLinesPath} stroke="var(--proof-axis)" strokeDasharray="2 4" />
        <path d={xoverLinesPath} stroke="var(--proof-axis)" />
        {autoMonoBass ? <path d={monoTrianglePath} fill="var(--proof-mark)" /> : null}
    </g>
);

function isClearOfCrossovers(freq: number, crossovers: readonly [number, number, number]): boolean {
    return crossovers.every((xover) => Math.abs(Math.log10(freq / xover)) > 0.06);
}

/** 29-line LR-4 stereo pan-trajectory screen over 20 Hz .. 20 kHz. */
export const ProofImagerScreen = ({
    patch,
    crossovers,
    effectiveWidths,
    hasAlert,
}: ProofImagerScreenProps): ReactElement => {
    const gradId = useId();
    const innerClipId = useId();
    const outerClipId = useId();
    const layout = createScreenLayout(hasAlert);
    const widthsAtSample = FREQ_SAMPLES.map((freqHz) =>
        computeImagerWidthAtFreq({ freqHz, crossovers, effectiveWidths })
    );
    const { trajectories, bodyPath } = buildTrajectories({ widthsAtSample, layout });
    const gradientStops = buildGradientStops(crossovers);

    const gridPath = GRID_FREQS.filter((freq) => isClearOfCrossovers(freq, crossovers))
        .map((freq) => `M${xFromFreq(freq).toFixed(1)} 0V${layout.plotHeight}`)
        .join('');
    const speakerLinesPath = [
        `M${PLOT_LEFT} ${layout.centerY - layout.speakerHalf}H${PLOT_RIGHT}`,
        `M${PLOT_LEFT} ${layout.centerY + layout.speakerHalf}H${PLOT_RIGHT}`,
    ].join('');
    const xoverLinesPath = crossovers
        .map((freq) => `M${Math.round(xFromFreq(freq)) + 0.5} 0V${layout.plotHeight}`)
        .join('');
    const monoTrianglePath = `M${Math.round(xFromFreq(crossovers[0])) + 0.5} ${layout.plotHeight}l5 -7h-10z`;

    return (
        <section className="proof-img-screen" aria-label="Stereo width" style={{ height: layout.height }}>
            <svg
                width={IMAGER_SCREEN_WIDTH}
                height={layout.height}
                role="img"
                aria-label="Where sounds panned from left to right end up, over frequency"
            >
                <ImagerScreenDefs
                    gradId={gradId}
                    innerClipId={innerClipId}
                    outerClipId={outerClipId}
                    gradientStops={gradientStops}
                    layout={layout}
                />
                <path d={gridPath} stroke="var(--proof-grid)" />
                <ImagerTrajectoryLayers
                    gradId={gradId}
                    innerClipId={innerClipId}
                    outerClipId={outerClipId}
                    trajectories={trajectories}
                    bodyPath={bodyPath}
                    speakerLinesPath={speakerLinesPath}
                    xoverLinesPath={xoverLinesPath}
                    monoTrianglePath={monoTrianglePath}
                    autoMonoBass={patch.imgAutoMonoBass}
                />
                <ImagerScreenLabels
                    layout={layout}
                    crossovers={crossovers}
                    effectiveWidths={effectiveWidths}
                    autoMonoBass={patch.imgAutoMonoBass}
                />
            </svg>
        </section>
    );
};
