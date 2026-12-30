/**
 * The curves of the Modulation tab's two pictures, as SVG paths on a field 100 wide and 100 high that is
 * stretched to the picture's size.
 */
import { CONTOUR_SEGMENTS, contourLevel, SEQUENCE_STEPS } from '../../models/FermenterModulation';

const FIELD = 100;
const POINTS_PER_SEGMENT = 24;

/**
 * The width of each contour segment, in percent. Not to scale: at its true share the 10 ms rise would be too
 * narrow to see or to label, and the held part has no length of its own.
 */
export const CONTOUR_SHARES: readonly number[] = [14, 32, 22, 32];

const round = (value: number): number => Number(value.toFixed(2));

/** 0 at the foot of the field and 1 at its top. */
export function contourPath(): string {
    let start = 0;
    const points = ['M0 100'];

    for (const [index, segment] of CONTOUR_SEGMENTS.entries()) {
        const share = CONTOUR_SHARES[index] ?? 0;
        for (let point = 1; point <= POINTS_PER_SEGMENT; point += 1) {
            const progress = point / POINTS_PER_SEGMENT;
            const level = contourLevel(segment, progress);
            points.push(`L${round(start + share * progress)} ${round(FIELD * (1 - level))}`);
        }
        start += share;
    }

    return points.join('');
}

/** Zero in the middle of the field, 1 at its top and -1 at its foot. */
export function stepsPath(): string {
    const width = FIELD / SEQUENCE_STEPS.length;

    return SEQUENCE_STEPS.map((step, index) => {
        const level = round((FIELD / 2) * (1 - step));
        const rise = index === 0 ? `M0 ${level}` : `V${level}`;
        return `${rise}H${round(width * (index + 1))}`;
    }).join('');
}
