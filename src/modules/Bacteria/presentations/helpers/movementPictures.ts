import { MAX_SPECTRAL_BLUR } from './bacteriaEngineConstants';
import { across, at, clampTo, linePath, type PictureInput, type PictureShape, type PictureSize } from './picturePath';

const CYCLE_WIDTH: Record<PictureSize, number> = { tile: 8, large: 10 };

/** Enough that a crest of the large picture's widest swing is missed by less than a pixel. */
const POINTS_PER_CYCLE: Record<PictureSize, number> = { tile: 16, large: 24 };

type Wave = { cycles: number; segments: number };

/** Two seconds of an LFO, or as many cycles as stay apart when it is faster than that. */
const waveOver = (rate: number, { width, size }: PictureInput): Wave => {
    const cycles = Math.min(2 * rate, width / CYCLE_WIDTH[size]);
    return { cycles, segments: Math.max(24, Math.ceil(cycles * POINTS_PER_CYCLE[size])) };
};

export const drawChorus = (input: PictureInput): PictureShape[] => {
    const { band, width, height } = input;
    const { cycles, segments } = waveOver(band.chorusRate, input);
    const middle = height / 2;
    const swing = clampTo(band.chorusDepth, 0, 1) * middle * 0.94;

    // The right channel runs a quarter turn ahead of the left.
    const channel = (lead: number): string =>
        linePath(
            across(segments).map((t) => ({
                x: t * width,
                y: middle - Math.sin(2 * Math.PI * (t * cycles + lead)) * swing,
            }))
        );

    return [
        { role: 'line', d: channel(0) },
        { role: 'second-line', d: channel(0.25) },
    ];
};

export const drawPhaser = (input: PictureInput): PictureShape[] => {
    const { band, width, height } = input;
    const { cycles, segments } = waveOver(band.phaserRate, input);
    const depth = clampTo(band.phaserDepth, 0, 1);

    return [0.52, 0.73, 0.94].map((rest) => {
        const points = across(segments).map((t) => {
            const lift = (Math.sin(2 * Math.PI * t * cycles) + 1) * depth * height * 0.24;
            return { x: t * width, y: height * rest - lift };
        });
        return { role: 'line', d: linePath(points) };
    });
};

export const drawSpectral = ({ band, width, height, size }: PictureInput): PictureShape[] => {
    const bars = size === 'large' ? 24 : 10;
    const framesPerBar = size === 'large' ? 0.4 : 1;
    const blur = clampTo(band.spectralBlur, 0, MAX_SPECTRAL_BLUR);
    const held = band.spectralFreeze ? 1 : blur;

    const d = Array.from({ length: bars }, (_, index) => {
        const level = held ** (index * framesPerBar);
        // A silent bar keeps a pixel, so the screen still shows where each one stands.
        const top = Math.min(height - 1, height - height * 0.92 * level);
        return `M${at({ x: ((index + 0.5) * width) / bars, y: height })}V${top.toFixed(1)}`;
    });
    return [{ role: 'line', d: d.join('') }];
};

export const drawFreqShift = ({ band, width, height }: PictureInput): PictureShape[] => {
    const spacing = width / 6;
    const moved = (clampTo(band.freqShiftHz, -1000, 1000) / 1000) * spacing * 0.9;
    const partials = [1, 2, 3, 4, 5].map((partial) => partial * spacing);
    const bars = (offset: number, top: number): string =>
        partials.map((x) => `M${at({ x: x + offset, y: height })}V${(height * top).toFixed(1)}`).join('');

    return [
        { role: 'ghost', d: bars(0, 0.35) },
        { role: 'line', d: bars(moved, 0.12) },
    ];
};
