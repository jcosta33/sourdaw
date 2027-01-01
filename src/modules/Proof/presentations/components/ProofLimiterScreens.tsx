import { type ReactElement, useId } from 'react';

import { type DitherMode } from '../../models/ProofPatch';
import { formatSignedDb } from '../helpers/proofChainStageMath';
import {
    DITHER_BITS_OFF_TOOLTIP,
    LIMITER_DITHER_HEIGHT,
    LIMITER_DITHER_WIDTH,
    LIMITER_MAIN_HEIGHT,
    LIMITER_MAIN_HEIGHT_ALERT,
    LIMITER_MAIN_WIDTH,
    LIMITER_PASSAGE_TOOLTIP,
    type LimiterPlotData,
    buildDitherPlotData,
    buildLimiterPlotData,
} from '../helpers/proofLimiterMath';

export type ProofLimiterMainScreenProps = {
    ceilingDb: number;
    lookaheadMs: number;
    releaseMs: number;
    hasAlert: boolean;
};

type LimiterLegendItem = {
    label: string;
    color: string;
    boxX: number;
    textX: number;
};

const LIMITER_LEGEND: readonly LimiterLegendItem[] = [
    { label: 'Before', color: 'var(--color-text-tertiary)', boxX: 638, textX: 650 },
    { label: 'Above ceiling', color: 'var(--proof-over)', boxX: 698, textX: 710 },
    { label: 'After', color: 'var(--proof-dev)', boxX: 800, textX: 812 },
];

const LimiterMainLabels = ({
    data,
    ceilingLabel,
    height,
}: {
    data: LimiterPlotData;
    ceilingLabel: string;
    height: number;
}): ReactElement => (
    <>
        <text x={34} y={data.ceilingY + 4} textAnchor="end" style={{ fill: 'var(--color-text-primary)' }}>
            {ceilingLabel}
        </text>
        <text x={34} y={data.negCeilingY + 4} textAnchor="end" style={{ fill: 'var(--color-text-primary)' }}>
            {ceilingLabel}
        </text>
        {data.gainTicks.map((tick) => (
            <text key={tick.value} x={34} y={tick.y} textAnchor="end">
                {tick.label}
            </text>
        ))}
        <text x={838} y={height - 34} textAnchor="end">
            Reduction
        </text>
        <text x={12} y={height - 9}>
            dB
        </text>
        <text x={44} y={height - 9}>
            0
        </text>
        {data.timeTicks.map((tick) => (
            <text key={tick.label} x={tick.x.toFixed(1)} y={height - 9} textAnchor="middle">
                {tick.label}
            </text>
        ))}
        {LIMITER_LEGEND.map((item) => (
            <g key={item.label}>
                <path d={`M${item.boxX} 10h7v7h-7z`} fill={item.color} />
                <text x={item.textX} y={18}>
                    {item.label}
                </text>
            </g>
        ))}
    </>
);

/** 468 ms test-passage waveform and gain-reduction SVG screen for Proof's Limiter tab. */
export const ProofLimiterMainScreen = ({
    ceilingDb,
    lookaheadMs,
    releaseMs,
    hasAlert,
}: ProofLimiterMainScreenProps): ReactElement => {
    const overClipId = useId();
    const height = hasAlert ? LIMITER_MAIN_HEIGHT_ALERT : LIMITER_MAIN_HEIGHT;
    const data = buildLimiterPlotData({ ceilingDb, lookaheadMs, releaseMs, height });
    const overClipPath = [
        `M0 0H${LIMITER_MAIN_WIDTH}V${data.ceilingY}H0z`,
        `M0 ${data.negCeilingY}H${LIMITER_MAIN_WIDTH}V${data.waveHeight}H0z`,
    ].join('');
    const lookaheadLines = [
        `M${data.dropX.toFixed(1)} 14V${height - 26}`,
        `M${data.meetX.toFixed(1)} 14V${data.waveHeight}`,
    ].join('');

    return (
        <section
            className="proof-lim-scr"
            aria-label="Limiting"
            title={LIMITER_PASSAGE_TOOLTIP}
            style={{ height }}
        >
            <svg
                width={LIMITER_MAIN_WIDTH}
                height={height}
                role="img"
                aria-label="A passage before and after the limiter, with the ceiling, the look-ahead and the reduction"
            >
                <defs>
                    <clipPath id={overClipId}>
                        <path d={overClipPath} />
                    </clipPath>
                </defs>
                <path d={`${data.gridPath}M44 ${data.centerY}H844`} stroke="var(--proof-grid)" />
                <g className="proof-lim-ink">
                    <path d={data.beforeArea} fill="var(--color-text-tertiary)" opacity="0.34" />
                    <g clipPath={`url(#${overClipId})`}>
                        <path d={data.beforeArea} fill="var(--proof-over)" opacity="0.8" />
                    </g>
                    <path d={data.afterArea} fill="var(--proof-dev)" opacity="0.5" />
                    <path d={data.wavePath} fill="none" stroke="var(--proof-dev)" strokeWidth="1.2" />
                    <path d={`M44 ${data.ceilingY}H844M44 ${data.negCeilingY}H844`} stroke="var(--proof-mark)" />
                    <path d={`M0 ${data.waveHeight + 0.5}H${LIMITER_MAIN_WIDTH}`} stroke="var(--proof-axis)" />
                    <path d={data.reductionAreaPath} fill="var(--proof-over)" opacity="0.2" />
                    <path d={data.reductionPath} fill="none" stroke="var(--proof-over)" strokeWidth="1.8" />
                    {data.hasDrop ? (
                        <>
                            <path d={lookaheadLines} stroke="var(--proof-mark)" strokeDasharray="2 3" opacity="0.7" />
                            <path d={`M${data.dropX} 14.5H${data.meetX}`} stroke="var(--proof-mark)" />
                            <text
                                x={(data.dropX - 6).toFixed(1)}
                                y={18}
                                textAnchor="end"
                                style={{ fill: 'var(--color-text-primary)' }}
                            >
                                {`${lookaheadMs.toFixed(1)} ms`}
                            </text>
                        </>
                    ) : null}
                </g>
                <LimiterMainLabels data={data} ceilingLabel={formatSignedDb(ceilingDb)} height={height} />
            </svg>
        </section>
    );
};

export type ProofDitherScreenProps = {
    mode: DitherMode;
    bits: number;
};

/** 10 ms -84 dBFS sine tone quantization SVG screen for Proof's Dither controls. */
export const ProofDitherScreen = ({ mode, bits }: ProofDitherScreenProps): ReactElement => {
    const data = buildDitherPlotData({ mode, bits });
    const axisBottomY = LIMITER_DITHER_HEIGHT - 24 + 0.5;
    let tooltip: string | undefined;
    if (mode === 'off') {
        tooltip = DITHER_BITS_OFF_TOOLTIP;
    }

    return (
        <section className="proof-lim-dither-scr" aria-label="Dither result" title={tooltip}>
            <svg
                width={LIMITER_DITHER_WIDTH}
                height={LIMITER_DITHER_HEIGHT}
                role="img"
                aria-label="A tone of −84 dB after the chosen dither"
            >
                <path d={data.gridPath} stroke="var(--proof-grid)" />
                <path d={`M44 ${data.axisY}H${LIMITER_DITHER_WIDTH - 14}`} stroke="var(--proof-axis)" />
                <path d={data.steppedPath} fill="none" stroke="var(--proof-moss)" strokeWidth="1" />
                <path d={data.sourcePath} fill="none" stroke="var(--proof-mark)" strokeWidth="1.6" />
                <path d={`M0 ${axisBottomY}H${LIMITER_DITHER_WIDTH}`} stroke="var(--proof-axis)" />
                <text x={44} y={LIMITER_DITHER_HEIGHT - 8}>
                    0
                </text>
                {data.timeTicks.map((tick) => (
                    <text key={tick.label} x={tick.x} y={LIMITER_DITHER_HEIGHT - 8} textAnchor="middle">
                        {tick.label}
                    </text>
                ))}
                {data.lsbLabel !== null ? (
                    <text x={34} y={data.lsbLabelY} textAnchor="end">
                        {data.lsbLabel}
                    </text>
                ) : null}
                <text x={12} y={LIMITER_DITHER_HEIGHT - 8}>
                    dB
                </text>
            </svg>
        </section>
    );
};
