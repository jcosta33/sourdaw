import { type ReactElement, useId } from 'react';

import { type ProofTarget } from '../../models/ProofPatch';
import {
    METERING_CORR_HEIGHT,
    METERING_LOUDNESS_HEIGHT,
    METERING_LOUDNESS_HEIGHT_ALERT,
    METERING_MAIN_WIDTH,
    METERING_RANGE_TOOLTIP,
    METERING_SIDE_WIDTH,
    METERING_TONAL_HEIGHT,
    type MeteringLoudnessData,
    type TonalBalanceData,
    buildCorrelationGaugeData,
    buildGainBarsData,
    buildMeteringLoudnessData,
    buildTonalBalanceData,
} from '../helpers/proofMeteringMath';
import { type ProofAnalyserStatus } from '../hooks/useProofAnalyser';

export type ProofMeteringLoudnessScreenProps = {
    samples: readonly number[];
    target: ProofTarget;
    targetLufs: number;
    integratedLufs: number;
    hasAlert: boolean;
};

const MeteringLoudnessLabels = ({
    data,
    height,
}: {
    data: MeteringLoudnessData;
    height: number;
}): ReactElement => (
    <>
        {data.tickCoords.map((tick) => (
            <text key={tick.value} x={30} y={tick.y + 3.5} textAnchor="end">
                {tick.label}
            </text>
        ))}
        <text x={data.plotLeft} y={height - 7}>
            30 s
        </text>
        {data.timeCoords.map((mark) => (
            <text key={mark.label} x={mark.x.toFixed(1)} y={height - 7} textAnchor="middle">
                {mark.label}
            </text>
        ))}
        <text x={data.plotRight} y={height - 7} textAnchor="end">
            Now
        </text>
        <text x={data.histRight + 13} y={height - 7} textAnchor="end">
            Range
        </text>
        <path d={`M${data.plotLeft + 8} 13h12`} stroke="var(--proof-dev)" strokeWidth="1.4" />
        <text x={data.plotLeft + 25} y={17}>
            Momentary
        </text>
        <path d={`M${data.plotLeft + 94} 13h12`} stroke="var(--proof-wide)" strokeWidth="2.4" />
        <text x={data.plotLeft + 111} y={17}>
            Short-term
        </text>
        <path
            d={`M${data.plotLeft + 180} 17l8 -4 -8 -4z`}
            transform={`rotate(180 ${data.plotLeft + 184} 13)`}
            fill="var(--proof-mark)"
        />
        <text x={data.plotLeft + 193} y={17}>
            Integrated
        </text>
        <text x={data.plotLeft + 8} y={data.targetLabelY} style={{ fill: 'var(--color-text-primary)' }}>
            {data.targetLabel}
        </text>
    </>
);

const MeteringLoudnessSeries = ({
    data,
    gradientId,
    aboveClipId,
}: {
    data: MeteringLoudnessData;
    gradientId: string;
    aboveClipId: string;
}): ReactElement => {
    const axesPath = `M${data.plotRight + 0.5} 0V${data.plotHeight}M0 ${data.plotHeight + 0.5}H${METERING_MAIN_WIDTH}`;
    const rangeBandPath = [
        `M${data.plotLeft} ${data.rangeTopY}H${data.plotRight}`,
        `V${data.rangeBottomY}H${data.plotLeft}z`,
    ].join('');
    const rangeBracketPath = `M${data.histRight + 6} ${data.rangeTopY}h7V${data.rangeBottomY}h-7`;

    return (
        <>
            {data.hasRange ? <path d={rangeBandPath} fill="var(--proof-wide)" opacity="0.12" /> : null}
            {data.momentaryAreaPath !== '' ? (
                <>
                    <path d={data.momentaryAreaPath} fill={`url(#${gradientId})`} />
                    <g clipPath={`url(#${aboveClipId})`}>
                        <path d={data.momentaryAreaPath} fill="var(--proof-over)" opacity="0.4" />
                    </g>
                    <path d={data.momentaryLinePath} fill="none" stroke="var(--proof-dev)" strokeWidth="1.2" />
                    <g clipPath={`url(#${aboveClipId})`}>
                        <path d={data.momentaryLinePath} fill="none" stroke="var(--proof-over)" strokeWidth="1.4" />
                    </g>
                </>
            ) : null}
            <path d={`M${data.plotLeft} ${data.targetY}H${METERING_MAIN_WIDTH - 14}`} stroke="var(--proof-mark)" />
            {data.shortTermLinePath !== '' ? (
                <>
                    <path d={data.shortTermLinePath} fill="none" stroke="var(--color-screen)" strokeWidth="4.8" />
                    <path d={data.shortTermLinePath} fill="none" stroke="var(--proof-wide)" strokeWidth="2.4" />
                </>
            ) : null}
            <path d={axesPath} stroke="var(--proof-axis)" />
            {data.histogramBars.map((bar) => (
                <path
                    key={bar.index}
                    d={bar.d}
                    fill={bar.aboveTarget ? 'var(--proof-over)' : 'var(--proof-dev)'}
                    opacity="0.6"
                />
            ))}
            {data.hasRange ? (
                <g>
                    <title>{METERING_RANGE_TOOLTIP}</title>
                    <path d={rangeBracketPath} fill="none" stroke="var(--proof-wide)" strokeWidth="1.2" />
                </g>
            ) : null}
            {data.hasIntegrated ? (
                <path
                    data-testid="metering-integrated-marker"
                    d={`M${data.plotRight + 2} ${data.integratedY}l8 -4v8z`}
                    fill="var(--proof-mark)"
                />
            ) : null}
        </>
    );
};

/** 30 s Momentary/Short-term loudness, 64-bin histogram, and 10th-95th range screen. */
export const ProofMeteringLoudnessScreen = ({
    samples,
    target,
    targetLufs,
    integratedLufs,
    hasAlert,
}: ProofMeteringLoudnessScreenProps): ReactElement => {
    const gradientId = useId();
    const aboveClipId = useId();
    const height = hasAlert ? METERING_LOUDNESS_HEIGHT_ALERT : METERING_LOUDNESS_HEIGHT;
    const data = buildMeteringLoudnessData({ samples, target, targetLufs, integratedLufs, height });

    const gridLines = [
        ...data.tickCoords.map((t) => `M${data.plotLeft} ${t.y}H${METERING_MAIN_WIDTH - 14}`),
        ...data.timeCoords.map((t) => `M${t.x.toFixed(1)} 0V${data.plotHeight}`),
    ].join('');

    return (
        <section className="proof-met-loud-scr" aria-label="Loudness" style={{ height }}>
            <svg
                width={METERING_MAIN_WIDTH}
                height={height}
                role="img"
                aria-label="Output loudness over the last 30 seconds, against the target"
            >
                <defs>
                    <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                        <stop stopColor="var(--proof-dev)" stopOpacity="var(--proof-body)" />
                        <stop offset="1" stopColor="var(--proof-dev)" stopOpacity="var(--proof-foot)" />
                    </linearGradient>
                    <clipPath id={aboveClipId}>
                        <path d={`M0 0H${METERING_MAIN_WIDTH}V${data.targetY}H0z`} />
                    </clipPath>
                </defs>
                <path d={gridLines} stroke="var(--proof-grid)" />
                <MeteringLoudnessSeries data={data} gradientId={gradientId} aboveClipId={aboveClipId} />
                <MeteringLoudnessLabels data={data} height={height} />
            </svg>
        </section>
    );
};

const MeteringTonalLabels = ({ data }: { data: TonalBalanceData }): ReactElement => (
    <>
        {data.dbTicks.map((tick) => (
            <text key={tick.value} x={30} y={tick.y + 3.5} textAnchor="end">
                {tick.label}
            </text>
        ))}
        <text x={12} y={METERING_TONAL_HEIGHT - 7}>
            dB
        </text>
        <text x={data.plotLeft} y={METERING_TONAL_HEIGHT - 7}>
            20 Hz
        </text>
        {data.freqTicks.map((tick) => (
            <text key={tick.freq} x={tick.x.toFixed(1)} y={METERING_TONAL_HEIGHT - 7} textAnchor="middle">
                {tick.label}
            </text>
        ))}
        <text x={data.plotRight} y={METERING_TONAL_HEIGHT - 7} textAnchor="end">
            20k
        </text>
        <path d={`M${data.plotRight - 268} 13h12`} stroke="var(--proof-mark)" strokeWidth="1.6" />
        <text x={data.plotRight - 251} y={17}>
            Target, ±3 dB
        </text>
        <path d={`M${data.plotRight - 160} 9h7v7h-7z`} fill="var(--proof-dev)" />
        <text x={data.plotRight - 148} y={17}>
            Output
        </text>
        <path d={`M${data.plotRight - 96} 9h7v7h-7z`} fill="var(--proof-over)" />
        <text x={data.plotRight - 84} y={17}>
            Outside target
        </text>
    </>
);

export type ProofMeteringTonalScreenProps = {
    status: ProofAnalyserStatus;
    fftData: Float32Array | null;
    fftVersion: number;
    sampleRate: number;
    fftSize: number;
    target: ProofTarget;
};

/** 100-bar log-spaced output spectrum screen against the Harman (+ Club EDM) ±3 dB target band. */
export const ProofMeteringTonalScreen = ({
    status,
    fftData,
    fftVersion,
    sampleRate,
    fftSize,
    target,
}: ProofMeteringTonalScreenProps): ReactElement => {
    const data = buildTonalBalanceData({ fftData, fftVersion, sampleRate, fftSize, target });
    const gridPath = [
        ...data.dbTicks.map((t) => `M${data.plotLeft} ${t.y}H${data.plotRight}`),
        ...data.freqTicks.map((f) => `M${f.x.toFixed(1)} 0V${data.plotHeight}`),
    ].join('');

    return (
        <section className="proof-met-tone-scr" aria-label="Tonal balance" data-fft-version={data.fftVersion}>
            <svg
                width={METERING_MAIN_WIDTH}
                height={METERING_TONAL_HEIGHT}
                role="img"
                aria-label="Output spectrum against the target curve"
            >
                <path d={gridPath} stroke="var(--proof-grid)" />
                {data.bars.map((bar) => {
                    const col = bar.outsideTarget ? 'var(--proof-over)' : 'var(--proof-dev)';
                    const fillOpacity = bar.outsideTarget ? 0.34 : 0.3;
                    const x = bar.x.toFixed(1);
                    const y = bar.y.toFixed(1);
                    const w = bar.width.toFixed(1);
                    const capH = Math.min(2, bar.height).toFixed(1);
                    return (
                        <g key={bar.index}>
                            <path d={`M${x} ${y}h${w}V${data.plotHeight}h-${w}z`} fill={col} opacity={fillOpacity} />
                            {bar.height > 0 ? <path d={`M${x} ${y}h${w}v${capH}h-${w}z`} fill={col} /> : null}
                        </g>
                    );
                })}
                <path d={data.bandAreaPath} fill="var(--proof-mark)" opacity="0.12" />
                <path
                    d={`${data.bandUpperPath}${data.bandLowerPath}`}
                    fill="none"
                    stroke="var(--proof-mark)"
                    opacity="0.3"
                />
                <path d={data.targetPath} fill="none" stroke="var(--proof-mark)" strokeWidth="1.6" />
                <path d={`M0 ${data.plotHeight + 0.5}H${METERING_MAIN_WIDTH}`} stroke="var(--proof-axis)" />
                <MeteringTonalLabels data={data} />
            </svg>
            {status === 'unavailable' ? (
                <div className="proof-met-unavailable" role="status">
                    Spectrum analyser unavailable — showing the target curve only
                </div>
            ) : null}
        </section>
    );
};

export type ProofMeteringGainScreenProps = { inputLufs: number; outputLufs: number; height: number };

/** Input and Output loudness horizontal comparison bars on a shared -36..0 LUFS scale. */
export const ProofMeteringGainScreen = ({
    inputLufs,
    outputLufs,
    height,
}: ProofMeteringGainScreenProps): ReactElement => {
    const data = buildGainBarsData({ inputLufs, outputLufs, height });
    const first = data.items[0];
    const second = data.items[1];
    let axisPath = '';
    if (first && second) {
        axisPath = `M14 ${first.y + 4.5}H${METERING_SIDE_WIDTH - 14}M14 ${second.y + 4.5}H${METERING_SIDE_WIDTH - 14}`;
    }

    return (
        <div className="proof-met-gain-scr">
            <svg width={data.width} height={data.height} role="img" aria-label="Input and output loudness on one scale">
                <path d={axisPath} stroke="var(--proof-axis)" />
                {data.items.map((item) => {
                    const barW = Math.max(0, item.barEndX - 14).toFixed(1);
                    const endX = item.barEndX.toFixed(1);
                    return (
                        <g key={item.label}>
                            <path d={`M14 ${item.y}h${barW}v9H14z`} fill={item.color} opacity="0.5" />
                            <path d={`M${endX} ${item.y}h2v9h-2z`} fill={item.color} />
                            <text x={14} y={item.y - 8}>
                                {item.label}
                            </text>
                            <text
                                x={METERING_SIDE_WIDTH - 14}
                                y={item.y - 8}
                                textAnchor="end"
                                style={{ fill: 'var(--color-text-primary)' }}
                            >
                                {item.valueText}
                            </text>
                        </g>
                    );
                })}
            </svg>
        </div>
    );
};

/** Correlation arc gauge (-1 to +1) for Proof's Metering tab. */
export const ProofMeteringCorrelationScreen = ({ correlation }: { correlation: number }): ReactElement => {
    const data = buildCorrelationGaugeData(correlation);

    return (
        <div className="proof-met-corr-scr">
            <svg width={data.width} height={METERING_CORR_HEIGHT} role="img" aria-label="Correlation from −1 to +1">
                <path d={data.outerArcPath} fill="none" stroke="var(--proof-axis)" />
                <path d={data.negArcPath} fill="none" stroke="var(--proof-clip)" strokeWidth="3" />
                <path d={data.posArcPath} fill="none" stroke="var(--proof-dev)" strokeWidth="3" opacity="0.6" />
                <path d={data.ticksPath} stroke="var(--color-text-tertiary)" />
                {data.labels.map((label) => (
                    <text key={label.text} x={label.x.toFixed(1)} y={label.y.toFixed(1)} textAnchor="middle">
                        {label.text}
                    </text>
                ))}
                <path d={data.needlePath} stroke="var(--proof-mark)" strokeWidth="2" />
            </svg>
        </div>
    );
};
