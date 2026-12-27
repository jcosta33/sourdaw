/**
 * Spectrogram (Waterfall) component.
 * Time×frequency heat map using Canvas2D.
 * Scrolls horizontally over time, displaying FFT magnitude as colour intensity
 * along the screen palette. The ramp runs from the screen bed towards the text
 * end: louder is brighter in Dark and darker in Light.
 *
 * The frequency axis is logarithmic, which is what audio analysers use: pitch
 * tracks the ratio of frequencies, not their difference, so a log axis gives
 * every octave the same height. On a linear axis against a 24 kHz Nyquist,
 * everything below 1 kHz is crushed into the bottom 1/24 of the display.
 */
import { type ReactElement, useRef, useEffect } from 'react';

import { useThemeRevision } from '#/components/useThemeRevision';
import { getMasterSpectrumAnalyser, getTrackSpectrumAnalyser } from '#/modules/AudioEngine/useCases';

import { screenColor } from '../renderers/screenPalette';

import { ScreenFrame } from './ScreenFrame';

type SpectrogramProps = {
    trackId?: string;
    width?: number;
    height?: number;
};

/** Bottom of the displayed range. Below this is subsonic for musical material. */
const MIN_DISPLAY_HZ = 20;

type BinRange = { start: number; end: number };

type BuildLogBinRangesInput = {
    height: number;
    binCount: number;
    sampleRate: number;
};

/**
 * Maps each pixel row (row 0 = top = highest frequency) to the half-open range
 * of FFT bins it covers, spaced logarithmically.
 *
 * Near the bottom of the axis many rows share one bin; near the top one row
 * spans many bins, which is why the range is computed from the row's frequency
 * edges rather than a fixed bins-per-pixel stride.
 */
const buildLogBinRanges = ({ height, binCount, sampleRate }: BuildLogBinRangesInput): BinRange[] => {
    const nyquist = sampleRate / 2;
    const hzPerBin = nyquist / binCount;
    const topHz = Math.max(nyquist, MIN_DISPLAY_HZ * 2);
    const span = topHz / MIN_DISPLAY_HZ;

    const ranges: BinRange[] = [];
    for (let y = 0; y < height; y++) {
        const upperEdge = (height - y) / height;
        const lowerEdge = (height - 1 - y) / height;
        const upperHz = MIN_DISPLAY_HZ * span ** upperEdge;
        const lowerHz = MIN_DISPLAY_HZ * span ** lowerEdge;

        const start = Math.min(Math.max(Math.floor(lowerHz / hzPerBin), 0), binCount - 1);
        const end = Math.min(Math.max(Math.ceil(upperHz / hzPerBin), start + 1), binCount);
        ranges.push({ start, end });
    }
    return ranges;
};

const COLOR_LUT_SIZE = 256;

type Rgb = { r: number; g: number; b: number };

type RampStop = { position: number; color: Rgb };

/** Parses `#rrggbb` or `#rgb`. Screen tokens are hex; anything else is a broken token and fails loudly. */
const parseHexColor = (hex: string): Rgb => {
    const digits = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim())?.[1];
    if (digits === undefined) {
        throw new Error(`Spectrogram palette expects #rgb or #rrggbb, got "${hex}"`);
    }
    const full = digits.length === 3 ? Array.from(digits, (digit) => digit + digit).join('') : digits;
    return {
        r: parseInt(full.slice(0, 2), 16),
        g: parseInt(full.slice(2, 4), 16),
        b: parseInt(full.slice(4, 6), 16),
    };
};

const mixRgb = (from: Rgb, to: Rgb, amount: number): Rgb => ({
    r: Math.round(from.r + (to.r - from.r) * amount),
    g: Math.round(from.g + (to.g - from.g) * amount),
    b: Math.round(from.b + (to.b - from.b) * amount),
});

/**
 * Builds the 256-entry RGB byte LUT from the screen palette: bed at 0, a
 * bed/trace midpoint at 0.3, trace at 0.55, heat at 0.8, then lit at 1. The ramp
 * runs from the bed towards the text end: louder is brighter in Dark and darker
 * in Light. Each entry interpolates linearly between its two neighbouring stops.
 * The stops are luminance-monotonic within each theme, so a louder bin never
 * paints against the grain of its theme.
 */
const buildSpectrogramLut = (): Uint8ClampedArray => {
    const bed = parseHexColor(screenColor.bed());
    const trace = parseHexColor(screenColor.trace());
    const [first, ...rest]: [RampStop, ...RampStop[]] = [
        { position: 0, color: bed },
        { position: 0.3, color: mixRgb(bed, trace, 0.5) },
        { position: 0.55, color: trace },
        { position: 0.8, color: parseHexColor(screenColor.heat()) },
        { position: 1, color: parseHexColor(screenColor.lit()) },
    ];

    const lut = new Uint8ClampedArray(COLOR_LUT_SIZE * 3);
    let from = first;
    let index = 0;
    // Each pair owns the entries up to and including its upper stop, so an entry on a stop stays with the lower pair.
    for (const to of rest) {
        while (index < COLOR_LUT_SIZE && index / (COLOR_LUT_SIZE - 1) <= to.position) {
            const time = index / (COLOR_LUT_SIZE - 1);
            const amount = (time - from.position) / (to.position - from.position);
            const color = mixRgb(from.color, to.color, amount);
            lut[index * 3] = color.r;
            lut[index * 3 + 1] = color.g;
            lut[index * 3 + 2] = color.b;
            index++;
        }
        from = to;
    }
    return lut;
};

export const Spectrogram = ({ trackId, width = 300, height = 100 }: SpectrogramProps): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const columnRef = useRef(0);
    // A theme switch changes the revision, which rebuilds the colour table below and
    // clears the history to the new bed, so two palettes never sit side by side.
    const themeRevision = useThemeRevision();

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return () => {};
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return () => {};
        }

        // Built once per effect from the screen palette (see buildSpectrogramLut).
        const colorLUT = buildSpectrogramLut();

        let rafId = 0;
        columnRef.current = 0;
        // Reused across frames — reallocated only if frequencyBinCount changes.
        let freqData: Float32Array<ArrayBuffer> | null = null;
        let binRanges: BinRange[] = [];
        let rangeBinCount = 0;
        let rangeSampleRate = 0;
        // One column of pixels, reused every frame.
        const column = ctx.createImageData(1, height);

        // Clear to the screen bed
        ctx.fillStyle = screenColor.bed();
        ctx.fillRect(0, 0, width, height);

        const draw = (): void => {
            let analyser = getMasterSpectrumAnalyser();
            if (trackId) {
                analyser = getTrackSpectrumAnalyser(trackId) ?? analyser;
            }

            const binCount = analyser.frequencyBinCount;
            const sampleRate = analyser.context.sampleRate;
            if (!freqData || freqData.length !== binCount) {
                freqData = new Float32Array(binCount);
            }
            if (binCount !== rangeBinCount || sampleRate !== rangeSampleRate) {
                binRanges = buildLogBinRanges({ height, binCount, sampleRate });
                rangeBinCount = binCount;
                rangeSampleRate = sampleRate;
            }
            analyser.getFloatFrequencyData(freqData);

            const col = columnRef.current % width;

            // Fill one column of pixels, then blit it in a single canvas call.
            // A per-pixel fillRect here cost one draw call and one fillStyle
            // write per row, i.e. it scaled with the height of the display.
            for (let y = 0; y < height; y++) {
                const range = binRanges[y]!;
                let maxDb = -100;
                for (let bin = range.start; bin < range.end; bin++) {
                    if (freqData[bin]! > maxDb) {
                        maxDb = freqData[bin]!;
                    }
                }

                // Normalize dB to 0-255
                const normalized = Math.max(0, Math.min(255, Math.round(((maxDb + 90) / 90) * 255)));
                column.data[y * 4] = colorLUT[normalized * 3]!;
                column.data[y * 4 + 1] = colorLUT[normalized * 3 + 1]!;
                column.data[y * 4 + 2] = colorLUT[normalized * 3 + 2]!;
                column.data[y * 4 + 3] = 255;
            }
            ctx.putImageData(column, col, 0);

            // Sweep cursor: a 1px lit line at reduced alpha
            const nextCol = (col + 1) % width;
            ctx.globalAlpha = 0.6;
            ctx.fillStyle = screenColor.lit();
            ctx.fillRect(nextCol, 0, 1, height);
            ctx.globalAlpha = 1;

            columnRef.current++;
            rafId = requestAnimationFrame(draw);
        };

        draw();
        return () => cancelAnimationFrame(rafId);
    }, [trackId, width, height, themeRevision]);

    return (
        <ScreenFrame>
            <canvas
                ref={canvasRef}
                width={width}
                height={height}
                className="block"
                aria-label="Spectrogram"
                role="img"
            />
        </ScreenFrame>
    );
};
