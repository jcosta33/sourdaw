/**
 * Where the names of a picture's handles stand: by their dots, inside the plot, covering neither a dot nor
 * another name, and clear of the drawn lines it is given. All in pixels from the plot's left and top.
 */

export const HANDLE_LABEL = { width: 28, height: 14 } as const;
const DOT_REACH = 4;
/** From a dot's centre to the near side of its name. */
const GAP = 6;
/** How near a line may come to a name: half its drawn width, and a little. */
const LINE_REACH = 1;
/** The grid searched for a free place where every place by the dot is taken. */
const SEARCH_STEP = 4;

type Point = { x: number; y: number };
type Box = { width: number; height: number };
type Rect = { left: number; top: number; width: number; height: number };

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

const meet = (a: Rect, b: Rect): boolean =>
    a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height;

/** Whether the segment from one point to the other passes through the box or within a line's reach of it. */
function passesThrough(from: Point, to: Point, { left, top, width, height }: Rect): boolean {
    // Each side of the box cuts the segment down to the stretch on its inner side (Liang–Barsky).
    const sides = [
        { step: from.x - to.x, room: from.x - (left - LINE_REACH) },
        { step: to.x - from.x, room: left + width + LINE_REACH - from.x },
        { step: from.y - to.y, room: from.y - (top - LINE_REACH) },
        { step: to.y - from.y, room: top + height + LINE_REACH - from.y },
    ];
    let enter = 0;
    let leave = 1;
    for (const { step, room } of sides) {
        if (step === 0) {
            if (room < 0) {
                return false;
            }
        } else if (step < 0) {
            enter = Math.max(enter, room / step);
        } else {
            leave = Math.min(leave, room / step);
        }
    }
    return enter <= leave;
}

const crosses = (line: readonly Point[], rect: Rect): boolean =>
    line.some((point, index) => index > 0 && passesThrough(line[index - 1]!, point, rect));

/**
 * The places a name can take by its dot, the best first, each held inside the plot. A line runs level through a
 * dot, so where there are lines a name stands above its dot, then below it, before beside it.
 */
function places({ x, y }: Point, box: Box, overFirst: boolean): [Rect, ...Rect[]] {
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

    const beside: [Rect, Rect] = [at(right, middle), at(left, middle)];
    const over: [Rect, Rect] = [at(centre, above), at(centre, below)];
    const near: [Rect, Rect, Rect, Rect] = overFirst ? [...over, ...beside] : [...beside, ...over];

    return [...near, at(right, above), at(left, above), at(right, below), at(left, below), ...further];
}

/** Every place on the plot, a few pixels apart, the nearest to the dot first. */
function everywhere({ x, y }: Point, box: Box): Rect[] {
    const { width, height } = HANDLE_LABEL;
    const found: Rect[] = [];
    for (let top = 0; top <= box.height - height; top += SEARCH_STEP) {
        for (let left = 0; left <= box.width - width; left += SEARCH_STEP) {
            found.push({ left, top, width, height });
        }
    }
    const away = (rect: Rect): number => Math.hypot(rect.left + width / 2 - x, rect.top + height / 2 - y);
    return found.sort((a, b) => away(a) - away(b));
}

export function placeHandleLabels(dots: readonly Point[], box: Box, lines: readonly (readonly Point[])[] = []): Rect[] {
    const taken: Rect[] = dots.map(({ x, y }) => ({
        left: x - DOT_REACH,
        top: y - DOT_REACH,
        width: 2 * DOT_REACH,
        height: 2 * DOT_REACH,
    }));

    const drawn = lines.length > 0;
    const isFree = (place: Rect): boolean =>
        !taken.some((other) => meet(place, other)) && !lines.some((line) => crosses(line, place));

    return dots.map((dot) => {
        const candidates = places(dot, box, drawn);
        let free = candidates.find(isFree);
        if (!free && drawn) {
            free = everywhere(dot, box).find(isFree);
        }
        const chosen = free ?? candidates[0];
        taken.push(chosen);
        return chosen;
    });
}
