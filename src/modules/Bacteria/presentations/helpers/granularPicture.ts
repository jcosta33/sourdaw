import { type BacteriaBand } from '../../models/BacteriaPatch';

import { GAUSSIAN_GRAIN_WIDTH, GRAIN_BUFFER_MS, PICTURE_SAMPLE_RATE } from './bacteriaEngineConstants';
import { acrossWith, at, clampTo, linePath, type PictureInput, type PictureShape } from './picturePath';

/** Grains that start closer than this are thinned, so a dense cloud stays readable. */
const ONSET_SPACING = 3;
const SAMPLE_MS = 1000 / PICTURE_SAMPLE_RATE;

// The engine shortens a grain whose play head would run into what is being recorded.
const grainLengthMs = (band: BacteriaBand): number => {
    const size = clampTo(band.grainSize, 1, 500);
    const offset = clampTo(band.grainPosOffset, 0, GRAIN_BUFFER_MS);
    const ratio = 2 ** (clampTo(band.grainPitch, -24, 24) / 12);
    if (band.grainFreeze) {
        return Math.min(size, offset / ratio + SAMPLE_MS);
    }
    if (ratio > 1) {
        return Math.min(size, offset / (ratio - 1) + SAMPLE_MS);
    }
    if (ratio < 1) {
        return Math.min(size, (GRAIN_BUFFER_MS - offset) / (1 - ratio) + SAMPLE_MS);
    }
    return size;
};

const envelope = (band: BacteriaBand, phase: number): number => {
    if (band.grainWindow === 'gaussian') {
        return Math.exp(-0.5 * ((phase - 0.5) * GAUSSIAN_GRAIN_WIDTH) ** 2);
    }
    return 0.5 * (1 - Math.cos(2 * Math.PI * phase));
};

export const drawGranular = ({ band, width, height, size }: PictureInput): PictureShape[] => {
    const span = size === 'large' ? 400 : 160;
    const gap = Math.max(1000 / clampTo(band.grainDensity, 1, 100), (span * ONSET_SPACING) / width);
    const length = grainLengthMs(band);
    // The window is read once per sample, so the last one sits just short of the end.
    const lastPhase = Math.max(0, 1 - SAMPLE_MS / length);
    const floor = height - 1;
    // A grain of one sample is the closed end of its window, so it makes no sound.
    if (length <= SAMPLE_MS) {
        return [{ role: 'line', d: `M0 ${floor}H${width}` }];
    }

    const grains = Array.from({ length: Math.ceil(span / gap - 1e-9) }, (_, index) => {
        const start = index * gap;
        const part = Math.min(1, (span - start) / length);
        const drawnWidth = (part * length * width) / span;
        const segments = clampTo(Math.round(drawnWidth / 2), 4, 24);
        // The window's crest is read exactly, or a grain of few segments would be drawn short of its height.
        const points = acrossWith(segments, [0.5 / part], drawnWidth).map((u) => ({
            x: ((start + u * part * length) / span) * width,
            y: floor - envelope(band, Math.min(u * part, lastPhase)) * height * 0.86,
        }));
        const from = at({ x: (start / span) * width, y: floor });
        const to = at({ x: ((start + part * length) / span) * width, y: floor });
        const line = linePath(points);
        return { line, area: `M${from}L${line.slice(1)}L${to}Z` };
    });

    return [
        { role: 'area', d: grains.map((grain) => grain.area).join('') },
        { role: 'line', d: grains.map((grain) => grain.line).join('') },
    ];
};
