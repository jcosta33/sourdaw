import { type ReactElement, useId } from 'react';

import { type ProofPatch } from '../../models/ProofPatch';
import {
    PROOF_BAND_COLORS,
    PROOF_STAGE_HEIGHT,
    PROOF_STAGE_WIDTH,
    type TapPeakPair,
    computeEqMiniCurve,
    dynReductionHeight,
    eqFreqToMiniX,
    formatCorrelation,
    formatCrossoverLabel,
    formatSignedDb,
    limiterPeakY,
    resolveDynGrForDisplay,
} from '../helpers/proofChainStageMath';
import {
    PROOF_EXCITER_BAND_NAMES,
    PROOF_EXCITER_HARMONICS,
    computeProofExciterHarmonics,
} from '../helpers/proofExciterHarmonicsMath';

const IMAGER_BANDS = ['Sub', 'Low-Mid', 'Hi-Mid', 'High'] as const;
const DYN_CROSSOVER_KEYS = ['low', 'mid', 'high'] as const;
const EXCITER_GRID_DBS = [-20, -40, -60] as const;

export type ProofEqMiniScreenProps = {
    eqBands: ProofPatch['eqBands'];
};

export const ProofEqMiniScreen = ({ eqBands }: ProofEqMiniScreenProps): ReactElement => {
    const clipId = useId();
    const curve = computeEqMiniCurve(eqBands);
    const x100 = eqFreqToMiniX(100);
    const x1k = eqFreqToMiniX(1000);
    const x10k = eqFreqToMiniX(10000);
    const gridPath = [
        `M${x100} 0V116`,
        `M${x1k} 0V116`,
        `M${x10k} 0V116`,
        `M0 ${curve.gridTickTopY}H156`,
        `M0 ${curve.gridTickBottomY}H156`,
    ].join('');

    return (
        <svg width={PROOF_STAGE_WIDTH} height={PROOF_STAGE_HEIGHT} role="img" aria-label="Equaliser response">
            <defs>
                <clipPath id={clipId}>
                    <rect x={0} y={0} width={PROOF_STAGE_WIDTH} height={116} />
                </clipPath>
            </defs>
            <path d={gridPath} stroke="var(--proof-grid)" />
            <path d="M0 58H156" stroke="var(--proof-axis)" />
            <g clipPath={`url(#${clipId})`}>
                {curve.bands.map((band) =>
                    band.fillPath.length > 0 ? (
                        <path key={band.bandIndex} d={band.fillPath} fill={band.color} opacity="0.34" />
                    ) : null
                )}
                <path d={curve.sumPath} fill="none" stroke="var(--proof-dev)" strokeWidth="1.6" />
            </g>
            {curve.bands.map((band) => (
                <circle
                    key={band.bandIndex}
                    cx={band.dotX}
                    cy={band.dotY}
                    r="2.5"
                    fill="var(--color-screen)"
                    stroke={band.color}
                    strokeWidth="1.2"
                />
            ))}
            <text x={8} y={curve.gridTickTopY - 4}>{`+${curve.gridTick}`}</text>
            <text x={8} y={curve.gridTickBottomY - 4}>{`−${curve.gridTick} dB`}</text>
            <text x={x100} y={130} textAnchor="middle">
                100
            </text>
            <text x={x1k} y={130} textAnchor="middle">
                1k
            </text>
            <text x={x10k} y={130} textAnchor="middle">
                10k
            </text>
        </svg>
    );
};

export type ProofDynMiniScreenProps = {
    dynGr: readonly number[];
    crossoverFreqs: ProofPatch['dynCrossoverFreqs'];
    bypassed: boolean;
};

export const ProofDynMiniScreen = ({ dynGr, crossoverFreqs, bypassed }: ProofDynMiniScreenProps): ReactElement => {
    const displayedGr = resolveDynGrForDisplay(dynGr, bypassed);
    const gridLevels = [1, 3, 6] as const;
    const gridPath = [
        'M39 0V92M78 0V92M117 0V92',
        ...gridLevels.map((gr) => `M0 ${Math.round(dynReductionHeight(gr)) + 0.5}H156`),
    ].join('');

    return (
        <svg width={PROOF_STAGE_WIDTH} height={PROOF_STAGE_HEIGHT} role="img" aria-label="Reduction in the four bands">
            <path d={gridPath} stroke="var(--proof-grid)" />
            {PROOF_EXCITER_BAND_NAMES.map((bandName, index) => {
                const gr = displayedGr[index] ?? 0;
                const height = dynReductionHeight(gr);
                const x = index * 39 + 9;
                const color = PROOF_BAND_COLORS[index] ?? PROOF_BAND_COLORS[0];
                const labelY = Math.min(88, height + 16);

                return (
                    <g key={bandName}>
                        <path d={`M${x} ${height + 1.5}h21V92h-21z`} fill={color} opacity="0.3" />
                        <path d={`M${x} 91h21v1.5h-21z`} fill={color} />
                        <path d={`M${x} 1.5h21v${height}h-21z`} fill="var(--proof-over)" opacity="0.34" />
                        <path d={`M${x} ${height}h21v1.5h-21z`} fill="var(--proof-over)" />
                        <text
                            x={x + 10.5}
                            y={labelY}
                            textAnchor="middle"
                            style={{ fill: 'var(--color-text-primary)' }}
                        >
                            {formatSignedDb(gr)}
                        </text>
                    </g>
                );
            })}
            <text x={8} y={108}>
                Reduction, dB
            </text>
            <path d="M39 114.5V118M78 114.5V118M117 114.5V118" stroke="var(--proof-axis)" />
            {DYN_CROSSOVER_KEYS.map((key, index) => {
                const freq = crossoverFreqs[index] ?? 1000;
                return (
                    <text key={key} x={39 * (index + 1)} y={130} textAnchor="middle">
                        {formatCrossoverLabel(freq)}
                    </text>
                );
            })}
        </svg>
    );
};

export type ProofImagerMiniScreenProps = {
    bandWidth: ProofPatch['imgBandWidth'];
    autoMonoBass: boolean;
    correlation: number;
};

export const ProofImagerMiniScreen = ({
    bandWidth,
    autoMonoBass,
    correlation,
}: ProofImagerMiniScreenProps): ReactElement => {
    const cx = 100;
    const half = 23;
    const clampedCorr = Math.max(-1, Math.min(1, Number.isFinite(correlation) ? correlation : 0));

    return (
        <svg
            width={PROOF_STAGE_WIDTH}
            height={PROOF_STAGE_HEIGHT}
            role="img"
            aria-label="Stereo width of the four bands"
        >
            <path d={`M${cx - half} 6V94M${cx + half} 6V94`} stroke="var(--proof-axis)" strokeDasharray="2 3" />
            {IMAGER_BANDS.map((bandName, index) => {
                const y = 74 - index * 22;
                const width = bandWidth[index] ?? 0;
                let radius = width * half;
                if (index === 0 && autoMonoBass) {
                    radius = 0;
                }
                const boxHalf = Math.max(1, radius);
                const color = PROOF_BAND_COLORS[index] ?? PROOF_BAND_COLORS[0];

                return (
                    <g key={bandName}>
                        <text x={8} y={y + 10}>
                            {bandName}
                        </text>
                        <path
                            d={`M${cx - boxHalf} ${y}h${2 * boxHalf}v13h-${2 * boxHalf}z`}
                            fill={color}
                            opacity={radius > 0 ? 0.5 : 1}
                        />
                        <path d={`M${cx - radius} ${y}v13M${cx + radius} ${y}v13`} stroke={color} strokeWidth="1.5" />
                    </g>
                );
            })}
            <text x={8} y={115}>
                Correlation
            </text>
            <text x={148} y={115} textAnchor="end" style={{ fill: 'var(--color-text-primary)' }}>
                {formatCorrelation(clampedCorr)}
            </text>
            <path d="M8 124.5H148M78 121V128" stroke="var(--proof-axis)" />
            <path d={`M78 123.5H${78 + 70 * clampedCorr}v2H78z`} fill="var(--proof-dev)" />
        </svg>
    );
};

export type ProofExciterMiniScreenProps = {
    excBands: ProofPatch['excBands'];
};

export const ProofExciterMiniScreen = ({ excBands }: ProofExciterMiniScreenProps): ReactElement => {
    const activeBands = computeProofExciterHarmonics(excBands);
    const bandCount = activeBands.length;
    let barWidth = 0;
    let description = 'Harmonics added: all bands off';
    if (bandCount > 0) {
        barWidth = Math.floor(17 / bandCount);
        description = `Harmonics added by ${activeBands.map((band) => band.bandName).join(', ')}`;
    }
    const yFromDb = (db: number): number => 24 + 92 * Math.min(1, -db / 80);
    const gridPath = EXCITER_GRID_DBS.map((db) => `M0 ${yFromDb(db)}H156`).join('');

    return (
        <svg width={PROOF_STAGE_WIDTH} height={PROOF_STAGE_HEIGHT} role="img" aria-label={description}>
            <title>{description}</title>
            <path d={gridPath} stroke="var(--proof-grid)" />
            {activeBands.map((band, activeIndex) => {
                const color = PROOF_BAND_COLORS[band.bandIndex] ?? PROOF_BAND_COLORS[0];
                return (
                    <g key={band.bandName}>
                        {PROOF_EXCITER_HARMONICS.map((harmonic, harmonicIndex) => {
                            const db = band.harmonicsDb[harmonicIndex] ?? -100;
                            const y = Math.round(yFromDb(db) * 2) / 2;
                            if (y >= 115) {
                                return null;
                            }
                            const x = 9 + harmonicIndex * 20.5 + activeIndex * (barWidth + 1);
                            return (
                                <g key={harmonic}>
                                    <path d={`M${x} ${y}h${barWidth}V116h-${barWidth}z`} fill={color} opacity="0.5" />
                                    <path d={`M${x} ${y}h${barWidth}v1.5h-${barWidth}z`} fill={color} />
                                </g>
                            );
                        })}
                    </g>
                );
            })}
            <path d="M0 116.5H156" stroke="var(--proof-axis)" />
            <text x={8} y={17}>
                Harmonics
            </text>
            <text x={148} y={yFromDb(-40) - 4} textAnchor="end">
                −40 dB
            </text>
            {PROOF_EXCITER_HARMONICS.map((harmonic, index) => (
                <text key={harmonic} x={18 + index * 20.5} y={130} textAnchor="middle">
                    {harmonic}
                </text>
            ))}
        </svg>
    );
};

export type ProofLimiterMiniScreenProps = {
    ceiling: number;
    limiterGrDb: number;
    before: TapPeakPair;
    after: TapPeakPair;
    bypassed: boolean;
};

const renderLimiterBar = ({
    x,
    peakDb,
    ceiling,
    ceilingY,
    color,
}: {
    x: number;
    peakDb: number;
    ceiling: number;
    ceilingY: number;
    color: string;
}): ReactElement => {
    const peakY = limiterPeakY(peakDb);
    const bodyTop = Math.max(peakY, ceilingY);

    return (
        <>
            {bodyTop < 116 ? <path d={`M${x} ${bodyTop}h13V116h-13z`} fill={color} opacity="0.45" /> : null}
            {peakDb > ceiling && peakY < ceilingY ? (
                <path d={`M${x} ${peakY}h13V${ceilingY}h-13z`} fill="var(--proof-over)" opacity="0.7" />
            ) : null}
        </>
    );
};

export const ProofLimiterMiniScreen = ({
    ceiling,
    limiterGrDb,
    before,
    after,
    bypassed,
}: ProofLimiterMiniScreenProps): ReactElement => {
    const ceilingY = limiterPeakY(ceiling);
    const textBaseY = Math.min(ceilingY, 84);
    let rawGr = 0;
    if (Number.isFinite(limiterGrDb)) {
        rawGr = Math.abs(limiterGrDb);
    }
    const displayedGr = bypassed ? 0 : rawGr;
    const gridPath = `M0 ${limiterPeakY(0)}H92M0 ${limiterPeakY(-6)}H92`;

    return (
        <svg
            width={PROOF_STAGE_WIDTH}
            height={PROOF_STAGE_HEIGHT}
            role="img"
            aria-label="Peaks before and after the limiter, against the ceiling"
        >
            <path d={gridPath} stroke="var(--proof-grid)" />
            {renderLimiterBar({
                x: 10,
                peakDb: before.peakL,
                ceiling,
                ceilingY,
                color: 'var(--color-text-tertiary)',
            })}
            {renderLimiterBar({
                x: 25,
                peakDb: before.peakR,
                ceiling,
                ceilingY,
                color: 'var(--color-text-tertiary)',
            })}
            {renderLimiterBar({
                x: 56,
                peakDb: after.peakL,
                ceiling,
                ceilingY,
                color: 'var(--proof-dev)',
            })}
            {renderLimiterBar({
                x: 71,
                peakDb: after.peakR,
                ceiling,
                ceilingY,
                color: 'var(--proof-dev)',
            })}
            <path d={`M0 ${ceilingY}H92`} stroke="var(--proof-mark)" />
            <text x={24} y={130} textAnchor="middle">
                Before
            </text>
            <text x={70} y={130} textAnchor="middle">
                After
            </text>
            <text x={148} y={textBaseY + 22} textAnchor="end">
                Reduction
            </text>
            <text
                x={148}
                y={textBaseY + 44}
                textAnchor="end"
                style={{ fontSize: '18px', fontWeight: 300, fill: 'var(--color-text-primary)' }}
            >
                {`${formatSignedDb(displayedGr)} dB`}
            </text>
        </svg>
    );
};
