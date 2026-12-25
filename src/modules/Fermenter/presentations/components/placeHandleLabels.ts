/**
 * Where the names of a picture's handles stand: beside their dots, inside the plot, covering neither a dot nor
 * another name. All in pixels from the plot's left and top.
 */

export const HANDLE_LABEL = { width: 28, height: 14 } as const;
const DOT_REACH = 4;
/** From a dot's centre to the near side of its name. */
const GAP = 6;

type Point = { x: number; y: number };
type Box = { width: number; height: number };
type Rect = { left: number; top: number; width: number; height: number };

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

const meet = (a: Rect, b: Rect): boolean =>
    a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height;

/** The places a name can take around its dot, the best first, each held inside the plot. */
function places({ x, y }: Point, box: Box): [Rect, ...Rect[]] {
    const { width, height } = HANDLE_LABEL;
    const at = (left: number, top: number): Rect => ({
        left: clamp(left, 0, box.width - width),
        top: clamp(top, 0, box.height - height),
        width,
        height,
    });
    const right = x + GAP;
    const left = x - GAP - width;
    const middle = y - height / 2;
    // A whole line off the middle, so that a name above or below clears the names beside the dot.
    const above = middle - height;
    const below = middle + height;
    const centre = x - width / 2;
    // Where the names of dots at one spot fill the near places, in a corner say, the next one out is free.
    const further = [
        at(right + width, middle),
        at(left - width, middle),
        at(centre, above - height),
        at(centre, below + height),
    ];

    return [
        at(right, middle),
        at(left, middle),
        at(centre, above),
        at(centre, below),
        at(right, above),
        at(left, above),
        at(right, below),
        at(left, below),
        ...further,
    ];
}

export function placeHandleLabels(dots: readonly Point[], box: Box): Rect[] {
    const taken: Rect[] = dots.map(({ x, y }) => ({
        left: x - DOT_REACH,
        top: y - DOT_REACH,
        width: 2 * DOT_REACH,
        height: 2 * DOT_REACH,
    }));

    return dots.map((dot) => {
        const candidates = places(dot, box);
        const free = candidates.find((place) => !taken.some((other) => meet(place, other))) ?? candidates[0];
        taken.push(free);
        return free;
    });
}
