import { type ReactElement } from 'react';

import { type ProofPatch } from '../../models/ProofPatch';
import { buildSvgPolylinePath } from '../helpers/proofDynamicsMath';
import {
    EXCITER_SCREEN_ALERT_HEIGHT,
    EXCITER_SCREEN_HEIGHT,
    EXCITER_SCREEN_WIDTH,
    PROOF_EXCITER_BAND_NAMES,
    PROOF_EXCITER_BAND_TOKENS,
    PROOF_EXCITER_TAB_HARMONICS,
    computeProofExciterBandHarmonicsDb,
    computeProofExciterSineCycle,
    computeProofExciterTransferCurve,
} from '../helpers/proofExciterHarmonicsMath';

export type ProofExciterScreenProps = {
    patch: ProofPatch;
    hasAlert: boolean;
};

const FOOT_HEIGHT = 26;
const CURVE_LEFT = 14;
const CURVE_WIDTH = 150;
const SINE_LEFT = 184;
const SINE_WIDTH = 168;
const BARS_LEFT = 392;
const BAR_STEP = 27;
const BAR_WIDTH = 17;
const DB_TICKS = [-20, -40, -60] as const;
const SCREEN_ARIA_LABEL =
    'For each band: the curve, one cycle of a −6 dB tone before and after, and the harmonics added';

type HarmonicBar = {
    harmonic: number;
    bodyPath: string;
    capPath: string;
    opacity: number;
};

type LaneGeometry = {
    bandIndex: number;
    bandName: string;
    bandColor: string;
    enabled: boolean;
    separatorPath: string;
    gridPath: string;
    dottedRefPath: string;
    curveFillPath: string;
    curveStrokePath: string;
    sineFillPath: string;
    sineBeforePath: string;
    sineAfterPath: string;
    harmonicAxisPath: string;
    bars: HarmonicBar[];
    dbTickLabels: Array<{ db: number; y: number; text: string }>;
};

function formatHarmonicLabel(harmonic: number): string {
    if (harmonic === 10) {
        return '';
    }
    if (harmonic === 2) {
        return '2nd';
    }
    if (harmonic === 3) {
        return '3rd';
    }
    return `${harmonic}th`;
}

function buildHarmonicBars({
    harmonicsDb,
    baseY,
    yFromDb,
}: {
    harmonicsDb: readonly number[];
    baseY: number;
    yFromDb: (db: number) => number;
}): HarmonicBar[] {
    const bars: HarmonicBar[] = [];

    for (let k = 0; k < PROOF_EXCITER_TAB_HARMONICS.length; k += 1) {
        const harmonic = PROOF_EXCITER_TAB_HARMONICS[k] ?? 2;
        const db = harmonicsDb[k] ?? -180;
        if (db < -79) {
            continue;
        }
        const y = yFromDb(db);
        const x = BARS_LEFT + k * BAR_STEP;
        const yFixed = y.toFixed(1);
        const opacity = harmonic % 2 === 1 ? 0.34 : 0.6;
        bars.push({
            harmonic,
            bodyPath: `M${x} ${yFixed}h${BAR_WIDTH}V${baseY}h-${BAR_WIDTH}z`,
            capPath: `M${x} ${yFixed}h${BAR_WIDTH}v2h-${BAR_WIDTH}z`,
            opacity,
        });
    }

    return bars;
}

function buildLaneCurveAndSine({
    band,
    mid,
    half,
}: {
    band: ProofPatch['excBands'][number];
    mid: number;
    half: number;
}): {
    dottedRefPath: string;
    curveFillPath: string;
    curveStrokePath: string;
    sineFillPath: string;
    sineBeforePath: string;
    sineAfterPath: string;
} {
    const yCurve = (value: number): number => mid - (value / 1.08) * half;
    const ySine = (value: number): number => mid - (value / 0.72) * half;

    const curvePoints: Array<readonly [number, number]> = computeProofExciterTransferCurve({
        satType: band.type,
        drive: band.drive,
        blend: band.blend,
    }).map(([sample, output]) => [CURVE_LEFT + ((sample + 1) / 2) * CURVE_WIDTH, yCurve(output)]);
    const curveStrokePath = buildSvgPolylinePath(curvePoints);
    const curveFillPath = `${curveStrokePath}L${CURVE_LEFT + CURVE_WIDTH} ${yCurve(1)}L${CURVE_LEFT} ${yCurve(-1)}Z`;

    const sineSamples = computeProofExciterSineCycle({
        satType: band.type,
        drive: band.drive,
        blend: band.blend,
    });
    const beforePoints: Array<readonly [number, number]> = sineSamples.map((entry) => [
        SINE_LEFT + entry.phaseRatio * SINE_WIDTH,
        ySine(entry.before),
    ]);
    const afterPoints: Array<readonly [number, number]> = sineSamples.map((entry) => [
        SINE_LEFT + entry.phaseRatio * SINE_WIDTH,
        ySine(entry.after),
    ]);
    const sineBeforePath = buildSvgPolylinePath(beforePoints);
    const sineAfterPath = buildSvgPolylinePath(afterPoints);
    const sineFillPath = `${sineAfterPath}${buildSvgPolylinePath([...beforePoints].reverse()).replace('M', 'L')}Z`;

    return {
        dottedRefPath: `M${CURVE_LEFT} ${yCurve(-1)}L${CURVE_LEFT + CURVE_WIDTH} ${yCurve(1)}`,
        curveFillPath,
        curveStrokePath,
        sineFillPath,
        sineBeforePath,
        sineAfterPath,
    };
}

function buildLaneGeometry({
    band,
    bandIndex,
    laneHeight,
}: {
    band: ProofPatch['excBands'][number];
    bandIndex: number;
    laneHeight: number;
}): LaneGeometry {
    const y0 = bandIndex * laneHeight;
    const mid = y0 + laneHeight / 2;
    const half = laneHeight / 2 - 9;
    const baseY = Math.round(y0 + laneHeight - 10);
    const yFromDb = (db: number): number => {
        const ratio = Math.min(1, Math.max(0, (db + 80) / 68));
        return baseY - (laneHeight - 22) * ratio;
    };

    let separatorPath = '';
    if (bandIndex > 0) {
        separatorPath = `M0 ${Math.round(y0) + 0.5}H${EXCITER_SCREEN_WIDTH}`;
    }
    const dbGridLines = DB_TICKS.map(
        (db) => `M${BARS_LEFT - 4} ${Math.round(yFromDb(db)) + 0.5}H${EXCITER_SCREEN_WIDTH - 40}`
    ).join('');
    const gridPath = [
        `M${CURVE_LEFT} ${mid}h${CURVE_WIDTH}`,
        `M${CURVE_LEFT + CURVE_WIDTH / 2} ${mid - half}v${2 * half}`,
        `M${SINE_LEFT} ${mid}h${SINE_WIDTH}`,
        dbGridLines,
    ].join('');

    const shapes = buildLaneCurveAndSine({ band, mid, half });
    const harmonicsDb = computeProofExciterBandHarmonicsDb({
        satType: band.type,
        drive: band.drive,
        blend: band.blend,
    });
    const bars = buildHarmonicBars({ harmonicsDb, baseY, yFromDb });
    const dbTickLabels = DB_TICKS.map((db) => ({
        db,
        y: Math.round(yFromDb(db)) + 4,
        text: `−${-db}`,
    }));

    return {
        bandIndex,
        bandName: PROOF_EXCITER_BAND_NAMES[bandIndex] ?? 'Sub',
        bandColor: PROOF_EXCITER_BAND_TOKENS[bandIndex] ?? PROOF_EXCITER_BAND_TOKENS[0],
        enabled: band.enabled,
        separatorPath,
        gridPath,
        ...shapes,
        harmonicAxisPath: `M${BARS_LEFT - 4} ${baseY + 0.5}H${EXCITER_SCREEN_WIDTH - 40}`,
        bars,
        dbTickLabels,
    };
}

const ExciterBandLane = ({ lane }: { lane: LaneGeometry }): ReactElement => (
    <>
        {lane.separatorPath.length > 0 ? <path d={lane.separatorPath} stroke="var(--proof-axis)" /> : null}
        <path d={lane.gridPath} stroke="var(--proof-grid)" />
        <g className="proof-exc-ink">
            <g data-exciter-lane={lane.bandIndex} opacity={lane.enabled ? undefined : 0.4}>
                <path d={lane.dottedRefPath} stroke="var(--color-text-tertiary)" strokeDasharray="2 4" opacity="0.7" />
                <path d={lane.curveFillPath} fill={lane.bandColor} opacity="0.2" />
                <path d={lane.curveStrokePath} fill="none" stroke={lane.bandColor} strokeWidth="2" />
                <path d={lane.sineFillPath} fill={lane.bandColor} opacity="0.3" />
                <path d={lane.sineBeforePath} fill="none" stroke="var(--color-text-tertiary)" strokeWidth="1.2" />
                <path d={lane.sineAfterPath} fill="none" stroke={lane.bandColor} strokeWidth="2" />
                {lane.bars.map((bar) => (
                    <g key={bar.harmonic}>
                        <path d={bar.bodyPath} fill={lane.bandColor} opacity={bar.opacity} />
                        <path d={bar.capPath} fill={lane.bandColor} />
                    </g>
                ))}
            </g>
        </g>
        <path d={lane.harmonicAxisPath} stroke="var(--proof-axis)" />
        {lane.dbTickLabels.map((tick) => (
            <text key={tick.db} x={EXCITER_SCREEN_WIDTH - 10} y={tick.y} textAnchor="end">
                {tick.text}
            </text>
        ))}
    </>
);

const ExciterScreenFooter = ({ height }: { height: number }): ReactElement => (
    <>
        <path d={`M0 ${height - FOOT_HEIGHT + 0.5}H${EXCITER_SCREEN_WIDTH}`} stroke="var(--proof-axis)" />
        <text x={CURVE_LEFT} y={height - 9}>
            Curve
        </text>
        <path d={`M${SINE_LEFT} ${height - 13}h12`} stroke="var(--color-text-tertiary)" strokeWidth="1.4" />
        <text x={SINE_LEFT + 17} y={height - 9}>
            Before
        </text>
        {PROOF_EXCITER_BAND_TOKENS.map((color, index) => (
            <path key={color} d={`M${SINE_LEFT + 66 + index * 3} ${height - 13}h3`} stroke={color} strokeWidth="2" />
        ))}
        <text x={SINE_LEFT + 83} y={height - 9}>
            After
        </text>
        {PROOF_EXCITER_TAB_HARMONICS.map((harmonic, index) => (
            <text key={harmonic} x={BARS_LEFT + index * BAR_STEP + BAR_WIDTH / 2} y={height - 9} textAnchor="middle">
                {formatHarmonicLabel(harmonic)}
            </text>
        ))}
        <text x={EXCITER_SCREEN_WIDTH - 10} y={height - 9} textAnchor="end">
            dB
        </text>
    </>
);

/** 4-lane Exciter visualization: transfer curve, −6 dB sine cycle before/after, and 2nd–11th harmonic bars. */
export const ProofExciterScreen = ({ patch, hasAlert }: ProofExciterScreenProps): ReactElement => {
    const height = hasAlert ? EXCITER_SCREEN_ALERT_HEIGHT : EXCITER_SCREEN_HEIGHT;
    const laneHeight = (height - FOOT_HEIGHT) / 4;
    const lanes = patch.excBands.map((band, bandIndex) => buildLaneGeometry({ band, bandIndex, laneHeight }));

    return (
        <section className="proof-exc-screen" aria-label="What each band adds" style={{ height }}>
            <svg width={EXCITER_SCREEN_WIDTH} height={height} role="img" aria-label={SCREEN_ARIA_LABEL}>
                {lanes.map((lane) => (
                    <ExciterBandLane key={lane.bandName} lane={lane} />
                ))}
                <ExciterScreenFooter height={height} />
            </svg>
        </section>
    );
};
