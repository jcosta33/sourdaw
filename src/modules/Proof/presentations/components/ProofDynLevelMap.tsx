import { type ReactElement, useId } from 'react';

import { type ProofPatch } from '../../models/ProofPatch';
import {
    DYN_BAND_NAMES,
    DYN_BAND_TOKENS,
    DYN_CROSSOVER_KEYS,
    DYN_LEVEL_MAP_ALERT_HEIGHT,
    DYN_LEVEL_MAP_HEIGHT,
    DYN_LEVEL_MAP_WIDTH,
    buildSvgPolylinePath,
    computeBandCentres,
    computeBandMakeupDb,
    computeLevelMapOutputDb,
    computeLiveBandMarker,
    formatDynHz,
    splitLr4Bands,
} from '../helpers/proofDynamicsMath';

export type ProofDynLevelMapProps = {
    patch: ProofPatch;
    dynGr: readonly number[];
    hasAlert: boolean;
};

const LEVEL_MAP_TOOLTIP =
    'Each line shows output level for a steady input every 3 dB from −45 to 0 dB with a 6 dB soft knee. ' +
    'Coloured lines are compressed; grey lines are untouched.';

const PLOT_LEFT = 44;
const PLOT_RIGHT = DYN_LEVEL_MAP_WIDTH - 48;
const TOP_DB = 4;
const LOW_DB = -46;
const SAMPLE_COUNT = 300;
const DB_TICKS = [0, -12, -24, -36] as const;
const INPUT_LEVELS = Array.from({ length: 16 }, (_, index) => -45 + index * 3);
const FREQ_SAMPLES = Array.from({ length: SAMPLE_COUNT }, (_, index) => 20 * 1000 ** (index / (SAMPLE_COUNT - 1)));

type MapCoords = {
    plotHeight: number;
    xFromFreq: (freqHz: number) => number;
    yFromDb: (db: number) => number;
};

type LevelLineSegment = {
    inputDb: number;
    isMajor: boolean;
    untouchedPath: string;
    compressedPath: string;
};

type LiveMarkerPoint = {
    bandName: string;
    x: number;
    y1: number;
    y2: number;
};

function createMapCoords(height: number): MapCoords {
    const plotHeight = height - 24;
    const xFromFreq = (freqHz: number): number => {
        const ratio = Math.log10(freqHz / 20) / 3;
        return PLOT_LEFT + (PLOT_RIGHT - PLOT_LEFT) * ratio;
    };
    const yFromDb = (db: number): number => 3 + ((TOP_DB - db) * (plotHeight - 3)) / (TOP_DB - LOW_DB);
    return { plotHeight, xFromFreq, yFromDb };
}

function buildGradientStops(
    crossovers: readonly [number, number, number],
    xFromFreq: (freqHz: number) => number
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
            color: DYN_BAND_TOKENS[index] ?? DYN_BAND_TOKENS[0],
        });
        stops.push({
            key: `high-${index}`,
            offset: highRatio.toFixed(4),
            color: DYN_BAND_TOKENS[index + 1] ?? DYN_BAND_TOKENS[3],
        });
    }

    return stops;
}

function splitInputLevelRun(
    points: ReadonlyArray<readonly [number, number]>,
    compressedFlags: readonly boolean[]
): { untouchedPath: string; compressedPath: string } {
    let compressedPath = '';
    let untouchedPath = '';
    let run: Array<readonly [number, number]> = [];
    let wasCompressed = compressedFlags[0] ?? false;

    for (let index = 0; index < points.length; index += 1) {
        const point = points[index];
        if (!point) {
            continue;
        }
        run.push(point);
        const isCompressed = compressedFlags[index] ?? false;
        if (isCompressed !== wasCompressed || index === points.length - 1) {
            const pathSegment = buildSvgPolylinePath(run);
            if (wasCompressed) {
                compressedPath += pathSegment;
            } else {
                untouchedPath += pathSegment;
            }
            run = [point];
            wasCompressed = isCompressed;
        }
    }

    return { untouchedPath, compressedPath };
}

function buildLevelLines({
    bandsAt,
    bands,
    coords,
}: {
    bandsAt: ReadonlyArray<readonly [number, number, number, number]>;
    bands: ProofPatch['dynBands'];
    coords: MapCoords;
}): LevelLineSegment[] {
    const lines: LevelLineSegment[] = [];

    for (const inputDb of INPUT_LEVELS) {
        const points: Array<readonly [number, number]> = [];
        const compressedFlags: boolean[] = [];

        for (let index = 0; index < FREQ_SAMPLES.length; index += 1) {
            const freq = FREQ_SAMPLES[index] ?? 20;
            const weights = bandsAt[index] ?? [1, 0, 0, 0];
            const outWithMakeup = computeLevelMapOutputDb({ inputDb, weights, bands, applyMakeup: true });
            const outNoMakeup = computeLevelMapOutputDb({ inputDb, weights, bands, applyMakeup: false });
            points.push([coords.xFromFreq(freq), coords.yFromDb(outWithMakeup)]);
            compressedFlags.push(outNoMakeup - inputDb < -0.15);
        }

        const { untouchedPath, compressedPath } = splitInputLevelRun(points, compressedFlags);
        lines.push({
            inputDb,
            isMajor: inputDb % 6 === 0,
            untouchedPath,
            compressedPath,
        });
    }

    return lines;
}

function buildCompressedBodyPath({
    bandsAt,
    bands,
    coords,
}: {
    bandsAt: ReadonlyArray<readonly [number, number, number, number]>;
    bands: ProofPatch['dynBands'];
    coords: MapCoords;
}): string {
    const roof: Array<readonly [number, number]> = [];
    const floor: Array<readonly [number, number]> = [];

    for (let index = 0; index < FREQ_SAMPLES.length; index += 1) {
        const freq = FREQ_SAMPLES[index] ?? 20;
        const weights = bandsAt[index] ?? [1, 0, 0, 0];
        const x = coords.xFromFreq(freq);
        const roofDb = computeLevelMapOutputDb({ inputDb: 0, weights, bands, applyMakeup: true });
        roof.push([x, coords.yFromDb(roofDb)]);
    }

    for (let index = FREQ_SAMPLES.length - 1; index >= 0; index -= 1) {
        const freq = FREQ_SAMPLES[index] ?? 20;
        const weights = bandsAt[index] ?? [1, 0, 0, 0];
        let floorDb = 0;
        for (let b = 0; b < 4; b += 1) {
            const band = bands[b];
            const weight = weights[b] ?? 0;
            if (band && !band.bypassed) {
                floorDb += weight * (band.threshold + computeBandMakeupDb(band));
            }
        }
        floor.push([coords.xFromFreq(freq), coords.yFromDb(floorDb)]);
    }

    return `${buildSvgPolylinePath(roof)}${buildSvgPolylinePath(floor).replace('M', 'L')}Z`;
}

function buildThresholdLines({
    bands,
    crossovers,
    coords,
}: {
    bands: ProofPatch['dynBands'];
    crossovers: readonly [number, number, number];
    coords: MapCoords;
}): Array<{ key: string; d: string }> {
    const edges = [20, crossovers[0], crossovers[1], crossovers[2], 20_000] as const;
    const lines: Array<{ key: string; d: string }> = [];

    for (let index = 0; index < 4; index += 1) {
        const band = bands[index];
        if (!band || band.bypassed) {
            continue;
        }
        const leftEdge = edges[index] ?? 20;
        const rightEdge = edges[index + 1] ?? 20_000;
        const x1 = coords.xFromFreq(leftEdge) + 7;
        const x2 = coords.xFromFreq(rightEdge) - 7;
        if (x1 >= x2) {
            continue;
        }
        const y = Math.round(coords.yFromDb(band.threshold + computeBandMakeupDb(band))) + 0.5;
        lines.push({
            key: DYN_BAND_NAMES[index] ?? String(index),
            d: `M${x1} ${y}H${x2}`,
        });
    }

    return lines;
}

function buildLiveMarkers({
    bands,
    dynGr,
    bypassed,
    centres,
    coords,
}: {
    bands: ProofPatch['dynBands'];
    dynGr: readonly number[];
    bypassed: boolean;
    centres: readonly [number, number, number, number];
    coords: MapCoords;
}): LiveMarkerPoint[] {
    if (bypassed) {
        return [];
    }
    const markers: LiveMarkerPoint[] = [];

    for (let index = 0; index < 4; index += 1) {
        const band = bands[index];
        if (!band) {
            continue;
        }
        const marker = computeLiveBandMarker({ band, grDb: dynGr[index] ?? 0, bypassed });
        if (!marker) {
            continue;
        }
        const centre = centres[index] ?? 1000;
        markers.push({
            bandName: DYN_BAND_NAMES[index] ?? String(index),
            x: Math.round(coords.xFromFreq(centre)),
            y1: coords.yFromDb(marker.topDb),
            y2: coords.yFromDb(marker.bottomDb),
        });
    }

    return markers;
}

type LevelMapInkProps = {
    gradId: string;
    patch: ProofPatch;
    dynGr: readonly number[];
    bandsAt: ReadonlyArray<readonly [number, number, number, number]>;
    centres: readonly [number, number, number, number];
    coords: MapCoords;
};

const LevelMapInk = ({ gradId, patch, dynGr, bandsAt, centres, coords }: LevelMapInkProps): ReactElement => {
    const levelLines = buildLevelLines({ bandsAt, bands: patch.dynBands, coords });
    const bodyPath = buildCompressedBodyPath({ bandsAt, bands: patch.dynBands, coords });
    const thresholdLines = buildThresholdLines({ bands: patch.dynBands, crossovers: patch.dynCrossoverFreqs, coords });
    const liveMarkers = buildLiveMarkers({
        bands: patch.dynBands,
        dynGr,
        bypassed: patch.dynBypassed,
        centres,
        coords,
    });
    const gridSegments = DB_TICKS.map((db) => `M${PLOT_LEFT} ${Math.round(coords.yFromDb(db)) + 0.5}H${PLOT_RIGHT}`);
    const xoverLinesPath = patch.dynCrossoverFreqs
        .map((freq) => `M${Math.round(coords.xFromFreq(freq)) + 0.5} 0V${coords.plotHeight}`)
        .join('');
    const xoverTrianglesPath = patch.dynCrossoverFreqs
        .map((freq) => `M${Math.round(coords.xFromFreq(freq)) + 0.5} ${coords.plotHeight}l5 -7h-10z`)
        .join('');

    return (
        <g className="proof-dyn-ink">
            <path d={gridSegments.join('')} stroke="var(--proof-grid)" />
            <path d={bodyPath} fill={`url(#${gradId})`} opacity="0.2" />
            {levelLines.map((line) => (
                <g key={line.inputDb} data-level-db={line.inputDb}>
                    {line.untouchedPath.length > 0 ? (
                        <path
                            d={line.untouchedPath}
                            fill="none"
                            stroke="var(--color-text-tertiary)"
                            strokeWidth="1"
                            opacity={line.isMajor ? 0.5 : 0.24}
                        />
                    ) : null}
                    {line.compressedPath.length > 0 ? (
                        <path
                            d={line.compressedPath}
                            fill="none"
                            stroke={`url(#${gradId})`}
                            strokeWidth={line.isMajor ? 1.5 : 1}
                            opacity={line.isMajor ? 1 : 0.6}
                        />
                    ) : null}
                </g>
            ))}
            {thresholdLines.map((line) => (
                <path key={line.key} d={line.d} stroke="var(--proof-mark)" strokeDasharray="2 4" />
            ))}
            <path d={xoverLinesPath} stroke="var(--proof-axis)" />
            {liveMarkers.map((marker) => (
                <g key={marker.bandName}>
                    <path
                        d={`M${marker.x - 3} ${marker.y1}h7V${marker.y2}h-7z`}
                        fill="var(--proof-over)"
                        opacity="0.55"
                    />
                    <circle cx={marker.x + 0.5} cy={marker.y2} r="4" fill="var(--proof-over)" />
                </g>
            ))}
            <path d={xoverTrianglesPath} fill="var(--proof-mark)" />
        </g>
    );
};

type LevelMapLabelsProps = {
    height: number;
    patch: ProofPatch;
    rightWeights: readonly [number, number, number, number];
    centres: readonly [number, number, number, number];
    coords: MapCoords;
};

const LevelMapLabels = ({ height, patch, rightWeights, centres, coords }: LevelMapLabelsProps): ReactElement => (
    <>
        {patch.dynCrossoverFreqs.map((freq, index) => (
            <text
                key={DYN_CROSSOVER_KEYS[index]}
                x={coords.xFromFreq(freq).toFixed(1)}
                y={height - 7}
                textAnchor="middle"
                style={{ fill: 'var(--color-text-primary)' }}
            >
                {formatDynHz(freq)}
            </text>
        ))}
        <text x={PLOT_LEFT} y={height - 7}>
            20 Hz
        </text>
        <text x={PLOT_RIGHT} y={height - 7} textAnchor="end">
            20k
        </text>
        {DB_TICKS.map((db) => (
            <text key={db} x={34} y={Math.round(coords.yFromDb(db)) + 4} textAnchor="end">
                {db === 0 ? '0' : `−${-db}`}
            </text>
        ))}
        <text x={10} y={height - 7}>
            Out
        </text>
        <text x={PLOT_RIGHT + 7} y={height - 7}>
            In, dB
        </text>
        {DB_TICKS.map((db) => {
            const outDb = computeLevelMapOutputDb({
                inputDb: db,
                weights: rightWeights,
                bands: patch.dynBands,
                applyMakeup: true,
            });
            return (
                <text key={db} x={PLOT_RIGHT + 7} y={coords.yFromDb(outDb) + 4}>
                    {db === 0 ? '0' : `−${-db}`}
                </text>
            );
        })}
        {DYN_BAND_NAMES.map((bandName, index) => (
            <text
                key={bandName}
                x={coords.xFromFreq(centres[index] ?? 1000).toFixed(1)}
                y={17}
                textAnchor="middle"
                style={{ fill: 'var(--color-text-secondary)' }}
            >
                {bandName}
            </text>
        ))}
    </>
);

/** 4-band level map SVG: steady 3 dB input curves, LR-4 colour transitions, thresholds, and live GR markers. */
export const ProofDynLevelMap = ({ patch, dynGr, hasAlert }: ProofDynLevelMapProps): ReactElement => {
    const gradId = useId();
    const height = hasAlert ? DYN_LEVEL_MAP_ALERT_HEIGHT : DYN_LEVEL_MAP_HEIGHT;
    const coords = createMapCoords(height);
    const bandsAt = FREQ_SAMPLES.map((freq) => splitLr4Bands(freq, patch.dynCrossoverFreqs));
    const centres = computeBandCentres(patch.dynCrossoverFreqs);
    const gradientStops = buildGradientStops(patch.dynCrossoverFreqs, coords.xFromFreq);
    const rightWeights = bandsAt[SAMPLE_COUNT - 1] ?? [0, 0, 0, 1];

    return (
        <section className="proof-dyn-screen" aria-label="Level map" title={LEVEL_MAP_TOOLTIP} style={{ height }}>
            <svg
                width={DYN_LEVEL_MAP_WIDTH}
                height={height}
                role="img"
                aria-label="Output level over frequency for steady input levels from −45 to 0 dB"
            >
                <defs>
                    <linearGradient
                        id={gradId}
                        gradientUnits="userSpaceOnUse"
                        x1={PLOT_LEFT}
                        y1={0}
                        x2={PLOT_RIGHT}
                        y2={0}
                    >
                        {gradientStops.map((stop) => (
                            <stop key={stop.key} offset={stop.offset} stopColor={stop.color} />
                        ))}
                    </linearGradient>
                </defs>
                <LevelMapInk
                    gradId={gradId}
                    patch={patch}
                    dynGr={dynGr}
                    bandsAt={bandsAt}
                    centres={centres}
                    coords={coords}
                />
                <LevelMapLabels
                    height={height}
                    patch={patch}
                    rightWeights={rightWeights}
                    centres={centres}
                    coords={coords}
                />
            </svg>
        </section>
    );
};
