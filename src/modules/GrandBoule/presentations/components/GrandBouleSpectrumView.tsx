import { type ReactElement, useEffect, useId, useRef, useState } from 'react';

import {
    SPECTRUM_CEIL_DB,
    SPECTRUM_FLOOR_DB,
    SPECTRUM_PLOT_HEIGHT,
    SPECTRUM_PLOT_WIDTH,
    SPECTRUM_REDUCED_MOTION_INTERVAL_MS,
    type RgbTriplet,
    buildSpectrumRowBinMap,
    computeScrollColumns,
    interpolateSpectrumColor,
    sampleSpectrumColumnDb,
} from '../helpers/grandBouleSpectrumModel';
import {
    STRINGS_BOTTOM,
    STRINGS_PX_PER_SEC,
    STRINGS_ROW_HEIGHT,
    STRINGS_SVG_HEIGHT,
    STRINGS_SVG_WIDTH,
    STRINGS_X0,
    type VerticalKeyboardGeometry,
    buildVerticalKeyboardGeometry,
    pianoKeyNoteName,
    pianoKeyRowY,
} from '../helpers/grandBouleStringsModel';

import { useSpectrumAnalyserTap } from './useSpectrumAnalyserTap';
import { useVerticalKeyboardPreview } from './useVerticalKeyboardPreview';

type GrandBouleSpectrumViewProps = {
    deviceId: string;
    activeNotes: ReadonlyMap<number, number>;
    engineReady: boolean;
    sustain: number;
    sustainThreshold: number;
    analyser: AnalyserNode | null;
    sampleRate: number | undefined;
    active: boolean;
    onPreviewNote: (midiNote: number, velocity: number) => (() => void) | undefined;
    onPreviewHoldChange: (held: boolean) => void;
};

const DEFAULT_SAMPLE_RATE = 48_000;

const DARK_PALETTE: readonly RgbTriplet[] = [
    [4, 3, 3],
    [100, 93, 84],
    [207, 196, 182],
    [255, 238, 214],
];

const LIGHT_PALETTE: readonly RgbTriplet[] = [
    [201, 196, 189],
    [114, 107, 96],
    [87, 77, 63],
    [29, 24, 18],
];

const OCTAVE_LABELS = [
    { key: 4, label: 'C1' },
    { key: 16, label: 'C2' },
    { key: 28, label: 'C3' },
    { key: 40, label: 'C4' },
    { key: 52, label: 'C5' },
    { key: 64, label: 'C6' },
    { key: 76, label: 'C7' },
    { key: 88, label: 'C8' },
] as const;

const SPECTRUM_TIME_TICKS = [
    { second: 0, label: 'Now', anchor: 'start' },
    { second: 5, label: '5', anchor: 'middle' },
    { second: 10, label: '10', anchor: 'middle' },
    { second: 15, label: '15 s ago', anchor: 'middle' },
] as const;

function parseRgbColor(cssValue: string): RgbTriplet | null {
    const hexMatch = /^#([0-9a-f]{6})$/iu.exec(cssValue.trim());
    if (hexMatch !== null) {
        const hex = hexMatch[1] ?? '';
        return [
            Number.parseInt(hex.slice(0, 2), 16),
            Number.parseInt(hex.slice(2, 4), 16),
            Number.parseInt(hex.slice(4, 6), 16),
        ];
    }
    const parts = cssValue.match(/[\d.]+/gu);
    if (parts === null || parts.length < 3) {
        return null;
    }
    const r = Number(parts[0]);
    const g = Number(parts[1]);
    const b = Number(parts[2]);
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
        return null;
    }
    return [r, g, b];
}

function readCssColor(container: Element, variableName: string, fallback: RgbTriplet): RgbTriplet {
    const probe = document.createElement('span');
    probe.style.color = `var(${variableName})`;
    container.append(probe);
    const resolved = getComputedStyle(probe).color;
    probe.remove();
    return parseRgbColor(resolved) ?? fallback;
}

function readSpectrumPalette(container: Element | null): readonly RgbTriplet[] {
    const defaults = document.documentElement.classList.contains('light') ? LIGHT_PALETTE : DARK_PALETTE;
    if (container === null) {
        return defaults;
    }
    return [
        readCssColor(container, '--color-screen', defaults[0] ?? [4, 3, 3]),
        readCssColor(container, '--gb-rest', defaults[1] ?? [100, 93, 84]),
        readCssColor(container, '--gb-dev', defaults[2] ?? [207, 196, 182]),
        readCssColor(container, '--gb-play', defaults[3] ?? [255, 238, 214]),
    ];
}

type PaintColumnsInput = {
    ctx: CanvasRenderingContext2D;
    analyser: AnalyserNode;
    dbBins: Float32Array<ArrayBuffer>;
    binMap: Float64Array;
    columnDb: Float32Array;
    colImage: ImageData;
    palette: readonly RgbTriplet[];
    cols: number;
};

function paintSpectrumColumns(input: PaintColumnsInput): void {
    const { ctx, analyser, dbBins, binMap, columnDb, colImage, palette, cols } = input;
    if (cols < SPECTRUM_PLOT_WIDTH) {
        ctx.drawImage(ctx.canvas, cols, 0);
    }
    analyser.getFloatFrequencyData(dbBins);
    sampleSpectrumColumnDb(dbBins, binMap, columnDb);

    const data = colImage.data;
    const span = SPECTRUM_CEIL_DB - SPECTRUM_FLOOR_DB;
    for (let y = 0; y < SPECTRUM_PLOT_HEIGHT; y += 1) {
        const db = columnDb[y] ?? SPECTRUM_FLOOR_DB;
        const [r, g, b] = interpolateSpectrumColor(palette, (db - SPECTRUM_FLOOR_DB) / span);
        const offset = y * 4;
        data[offset] = Math.round(r);
        data[offset + 1] = Math.round(g);
        data[offset + 2] = Math.round(b);
        data[offset + 3] = 255;
    }

    for (let x = 0; x < cols; x += 1) {
        ctx.putImageData(colImage, x, 0);
    }
}

function useSpectrumCanvasLoop({
    active,
    dedicatedAnalyser,
    effectiveSampleRate,
    canvasRef,
    plotRef,
}: {
    active: boolean;
    dedicatedAnalyser: AnalyserNode | null;
    effectiveSampleRate: number;
    canvasRef: { current: HTMLCanvasElement | null };
    plotRef: { current: HTMLDivElement | null };
}): void {
    const paletteRef = useRef<readonly RgbTriplet[]>(DARK_PALETTE);
    const [documentHidden, setDocumentHidden] = useState(() => document.hidden);

    useEffect(() => {
        const onVisibilityChange = (): void => {
            setDocumentHidden(document.hidden);
        };
        document.addEventListener('visibilitychange', onVisibilityChange);
        return () => document.removeEventListener('visibilitychange', onVisibilityChange);
    }, []);

    useEffect(() => {
        paletteRef.current = readSpectrumPalette(plotRef.current);
        const observer = new MutationObserver(() => {
            paletteRef.current = readSpectrumPalette(plotRef.current);
        });
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
        return () => observer.disconnect();
    }, [plotRef]);

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!active || documentHidden || dedicatedAnalyser === null || canvas === null) {
            return undefined;
        }
        const ctx = canvas.getContext('2d');
        if (ctx === null) {
            return undefined;
        }

        const binCount = dedicatedAnalyser.frequencyBinCount;
        const dbBins = new Float32Array(new ArrayBuffer(binCount * Float32Array.BYTES_PER_ELEMENT));
        const binMap = buildSpectrumRowBinMap(dedicatedAnalyser.fftSize, effectiveSampleRate);
        const columnDb = new Float32Array(SPECTRUM_PLOT_HEIGHT);
        const colImage = ctx.createImageData(1, SPECTRUM_PLOT_HEIGHT);

        let rafId = 0;
        let lastTimestamp: number | null = null;
        let pendingColumns = 0;

        const frame = (timestamp: number): void => {
            if (lastTimestamp === null) {
                lastTimestamp = timestamp;
            }
            const deltaMs = Math.max(0, timestamp - lastTimestamp);
            const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

            if (!reducedMotion || deltaMs >= SPECTRUM_REDUCED_MOTION_INTERVAL_MS) {
                lastTimestamp = timestamp;
                pendingColumns += computeScrollColumns(deltaMs);
                const cols = Math.min(SPECTRUM_PLOT_WIDTH, Math.floor(pendingColumns));
                if (cols > 0) {
                    pendingColumns -= cols;
                    paintSpectrumColumns({
                        ctx,
                        analyser: dedicatedAnalyser,
                        dbBins,
                        binMap,
                        columnDb,
                        colImage,
                        palette: paletteRef.current,
                        cols,
                    });
                }
            }
            rafId = window.requestAnimationFrame(frame);
        };

        rafId = window.requestAnimationFrame(frame);
        return () => window.cancelAnimationFrame(rafId);
    }, [active, documentHidden, dedicatedAnalyser, effectiveSampleRate, canvasRef]);
}

type SpectrumSvgProps = {
    svgRef: { current: SVGSVGElement | null };
    rampId: string;
    geometry: VerticalKeyboardGeometry;
    focusedKey: number;
    keyboardFocused: boolean;
    pointerHandlers: ReturnType<typeof useVerticalKeyboardPreview>['pointerHandlers'];
};

const SpectrumSvg = ({
    svgRef,
    rampId,
    geometry,
    focusedKey,
    keyboardFocused,
    pointerHandlers,
}: SpectrumSvgProps): ReactElement => {
    const tickPath = [5, 10, 15]
        .map((second) => `M${STRINGS_X0 + second * STRINGS_PX_PER_SEC + 0.5} ${STRINGS_BOTTOM}v4`)
        .join('');

    return (
        <svg
            ref={svgRef}
            viewBox={`0 0 ${STRINGS_SVG_WIDTH} ${STRINGS_SVG_HEIGHT}`}
            width={STRINGS_SVG_WIDTH}
            height={STRINGS_SVG_HEIGHT}
            role="img"
            aria-label="Loudness of the track output from A0 to C8 over the last 17 seconds. Click a key to hear it."
            className="select-none touch-none"
            onPointerDown={pointerHandlers.onPointerDown}
            onPointerUp={pointerHandlers.onPointerUp}
            onPointerCancel={pointerHandlers.onPointerCancel}
            onPointerLeave={pointerHandlers.onPointerLeave}
            onLostPointerCapture={pointerHandlers.onLostPointerCapture}
        >
            <path d={geometry.whiteKeys.restPath} fill="var(--gb-ivory)" />
            <path d={geometry.whiteKeys.playPath} fill="var(--gb-play)" />
            <path d={geometry.blackKeys.cutoutPath} fill="var(--color-screen)" />
            <path d={geometry.blackKeys.restPath} fill="var(--gb-ebony)" />
            <path d={geometry.blackKeys.playPath} fill="var(--gb-play)" />
            {keyboardFocused ? (
                <rect
                    x={30.5}
                    y={pianoKeyRowY(focusedKey) + 0.5}
                    width={45}
                    height={STRINGS_ROW_HEIGHT - 1}
                    fill="none"
                    stroke="var(--color-border-focus)"
                />
            ) : null}
            <path d={geometry.feltPath} fill="var(--gb-felt)" fillOpacity={geometry.damperOpacity} />
            {OCTAVE_LABELS.map(({ key, label }) => (
                <text key={label} x={24} y={pianoKeyRowY(key) + 7} textAnchor="end">
                    {label}
                </text>
            ))}
            <path d={tickPath} stroke="var(--gb-axis)" />
            {SPECTRUM_TIME_TICKS.map(({ second, label, anchor }) => (
                <text
                    key={second}
                    x={STRINGS_X0 + second * STRINGS_PX_PER_SEC}
                    y={STRINGS_BOTTOM + 16}
                    textAnchor={anchor}
                >
                    {label}
                </text>
            ))}
            <defs>
                <linearGradient id={rampId}>
                    <stop stopColor="var(--color-screen)" />
                    <stop offset="0.333" stopColor="var(--gb-rest)" />
                    <stop offset="0.667" stopColor="var(--gb-dev)" />
                    <stop offset="1" stopColor="var(--gb-play)" />
                </linearGradient>
            </defs>
            <text x={STRINGS_X0} y={23}>
                Track output
            </text>
            <text x={292} y={23} textAnchor="end">
                {'\u2212100'}
            </text>
            <rect x={300} y={15} width={120} height={8} fill={`url(#${rampId})`} stroke="var(--gb-grid)" />
            <text x={428} y={23}>
                {'\u221230 dB'}
            </text>
        </svg>
    );
};

export const GrandBouleSpectrumView = ({
    deviceId,
    activeNotes,
    engineReady,
    sustain,
    sustainThreshold,
    analyser,
    sampleRate,
    active,
    onPreviewNote,
    onPreviewHoldChange,
}: GrandBouleSpectrumViewProps): ReactElement => {
    const rampId = useId();
    const svgRef = useRef<SVGSVGElement | null>(null);
    const plotRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);

    const dedicatedAnalyser = useSpectrumAnalyserTap(analyser, active);
    const preview = useVerticalKeyboardPreview({
        deviceId,
        svgRef,
        onPreviewNote,
        onPreviewHoldChange,
        active,
    });
    const geometry = buildVerticalKeyboardGeometry({ activeNotes, engineReady, sustain, sustainThreshold });
    const effectiveSampleRate = sampleRate ?? DEFAULT_SAMPLE_RATE;

    useSpectrumCanvasLoop({
        active,
        dedicatedAnalyser,
        effectiveSampleRate,
        canvasRef,
        plotRef,
    });

    return (
        <>
            <SpectrumSvg
                svgRef={svgRef}
                rampId={rampId}
                geometry={geometry}
                focusedKey={preview.focusedKey}
                keyboardFocused={preview.keyboardFocused}
                pointerHandlers={preview.pointerHandlers}
            />
            <div
                className="grand-boule-strings-keybed"
                role="slider"
                tabIndex={0}
                aria-label="Piano keyboard"
                aria-orientation="vertical"
                aria-valuemin={1}
                aria-valuemax={88}
                aria-valuenow={preview.focusedKey}
                aria-valuetext={pianoKeyNoteName(preview.focusedKey)}
                onFocus={preview.keyboardHandlers.onFocus}
                onBlur={preview.keyboardHandlers.onBlur}
                onKeyDown={preview.keyboardHandlers.onKeyDown}
                onKeyUp={preview.keyboardHandlers.onKeyUp}
            />
            <div ref={plotRef} className="grand-boule-spectrum-plot">
                {dedicatedAnalyser === null ? (
                    <p className="grand-boule-strings-empty">No track analyser is available</p>
                ) : (
                    <canvas
                        ref={canvasRef}
                        width={SPECTRUM_PLOT_WIDTH}
                        height={SPECTRUM_PLOT_HEIGHT}
                        className="grand-boule-spectrum-canvas"
                        aria-hidden="true"
                    />
                )}
            </div>
        </>
    );
};
