// On the disc's 54 grid a line runs from radius 14 out to between 15.5 and 23.5 by its level.
const CENTRE = 27;
const INNER_RADIUS = 14;
const SILENT_RADIUS = 15.5;
const LEVEL_SPAN = 8;
const LEVEL_FLOOR = 0.06;

export const LOOP_SOUND_LINES = 72;

function pointAt(radius: number, angle: number): string {
    const x = (CENTRE + radius * Math.sin(angle)).toFixed(2);
    const y = (CENTRE - radius * Math.cos(angle)).toFixed(2);
    return `${x} ${y}`;
}

/** One path of radial lines, clockwise from the top, that draws a loop's peaks once round. */
export function buildLoopSoundPath(peaks: ArrayLike<number>): string {
    return Array.from(peaks, (peak, index) => {
        const angle = (index / peaks.length) * 2 * Math.PI;
        const level = Math.min(1, Math.max(LEVEL_FLOOR, peak));
        return `M${pointAt(INNER_RADIUS, angle)}L${pointAt(SILENT_RADIUS + LEVEL_SPAN * level, angle)}`;
    }).join('');
}
