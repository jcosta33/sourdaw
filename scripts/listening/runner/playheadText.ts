import { BEATS_PER_BAR } from './rulerCalibration';

const TICKS_PER_BEAT = 480;
const MUSICAL_POSITION = /(\d+)\.(\d+)\.(\d{3})/u;

/**
 * The transport readout shows `bar.beat.tick` (1-based, 480 ticks per beat).
 * Returns the beat position in 4/4, or null when the readout is not in bars mode.
 */
export function parsePlayheadBeat(text: string): number | null {
    const match = MUSICAL_POSITION.exec(text);
    if (match === null) {
        return null;
    }
    const bar = Number(match[1]);
    const beat = Number(match[2]);
    const tick = Number(match[3]);
    return (bar - 1) * BEATS_PER_BAR + (beat - 1) + tick / TICKS_PER_BEAT;
}

const RENDER_RANGE_LOOP = /Loop region \(beat (-?\d+(?:\.\d+)?) → (-?\d+(?:\.\d+)?)\)/u;

/** Reads the loop beats the Export dialog offers, or null while no loop is set. */
export function parseLoopRegionLabel(text: string): { startBeat: number; endBeat: number } | null {
    const match = RENDER_RANGE_LOOP.exec(text);
    if (match === null) {
        return null;
    }
    return { startBeat: Number(match[1]), endBeat: Number(match[2]) };
}
