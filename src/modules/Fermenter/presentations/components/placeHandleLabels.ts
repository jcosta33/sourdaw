/**
 * Where the names of a picture's handles stand: by their dots, inside the plot, covering neither a dot nor
 * another name. Where it is given the drawn lines, a name also stands within 16px of its dot and clear of them,
 * or, with no clear place that near, on them with a patch behind its text. All in pixels from the plot's left
 * and top.
 */

export const HANDLE_LABEL = { width: 28, height: 14 } as const;
/** How far the patch behind a name that stands on a line reaches round its text. */
const PATCH_MARGIN = 2;
const DOT_REACH = 4;
/** From a dot's centre to the near side of its name. */
const GAP = 6;
/** The farthest a name by a line may stand: from its dot's centre to the near side of its box. */
const REACH = 16;
/** How near a line may come to a name: half its drawn width, and a little. */
const LINE_REACH = 1;
/** The grid searched for a clear place where every place by the dot is taken. */
const SEARCH_STEP = 2;

type Point = { x: number; y: number };
type Box = { width: number; height: number };
type Rect = { left: number; top: number; width: number; height: number };
/** Where one name stands. `onLine` says a line runs behind it, which its patch hides. */
type Name = Rect & { onLine?: true };

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

const meet = (a: Rect, b: Rect): boolean =>
    a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height;

/** How much of the segment from one point to the other runs through the box or within a line's reach of it. */
function lengthInside(from: Point, to: Point, { left, top, width, height }: Rect): number | null {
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
                return null;
            }
        } else if (step < 0) {
            enter = Math.max(enter, room / step);
        } else {
            leave = Math.min(leave, room / step);
        }
    }
    return enter <= leave ? (leave - enter) * Math.hypot(to.x - from.x, to.y - from.y) : null;
}

const crosses = (line: readonly Point[], rect: Rect): boolean =>
    line.some((point, index) => {
        const before = line[index - 1];
        return before !== undefined && lengthInside(before, point, rect) !== null;
    });

/** How much of the lines runs behind a name, in pixels. */
const lengthBehind = (lines: readonly (readonly Point[])[], rect: Rect): number =>
    lines
        .flatMap((line) =>
            line.slice(1).map((point, index) => {
                const before = line[index];
                return before ? (lengthInside(before, point, rect) ?? 0) : 0;
            })
        )
        .reduce((total, length) => total + length, 0);

/**
 * What a name takes up: its box, and where it stands on a line its patch above and below. A name's text is
 * narrower than its box by more than the patch reaches, so a patch adds no width.
 */
function space({ left, top, width, height, onLine }: Name): Rect {
    const margin = onLine ? PATCH_MARGIN : 0;
    return { left, top: top - margin, width, height: height + 2 * margin };
}

/** Every order of the first `count` whole numbers, the rising one first. */
function orders(count: number): number[][] {
    if (count === 0) {
        return [[]];
    }
    return orders(count - 1).flatMap((order) =>
        Array.from({ length: count }, (_, back) => {
            const at = order.length - back;
            return [...order.slice(0, at), count - 1, ...order.slice(at)];
        })
    );
}

/** From a dot's centre to the nearest edge of a name's box. */
const distance = ({ x, y }: Point, { left, top, width, height }: Rect): number =>
    Math.hypot(Math.max(left - x, 0, x - left - width), Math.max(top - y, 0, y - top - height));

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

/** The places on the plot within reach of the dot, a few pixels apart, the nearest first. */
function withinReach(dot: Point, box: Box): Rect[] {
    const { width, height } = HANDLE_LABEL;
    const found: Rect[] = [];
    for (let down = -REACH - height; down <= REACH; down += SEARCH_STEP) {
        for (let across = -REACH - width; across <= REACH; across += SEARCH_STEP) {
            const left = clamp(dot.x + across, 0, box.width - width);
            const top = clamp(dot.y + down, 0, box.height - height);
            const place = { left, top, width, height };
            if (distance(dot, place) <= REACH) {
                found.push(place);
            }
        }
    }
    const fromCentre = ({ left, top }: Rect): number => Math.hypot(left + width / 2 - dot.x, top + height / 2 - dot.y);
    return found.sort((a, b) => distance(dot, a) - distance(dot, b) || fromCentre(a) - fromCentre(b));
}

/**
 * The places right and left of the dot, level with it and as far off as a name may stand, the one with less line
 * behind it first, and the right one where they run alike. A side the plot has no room for is left out.
 */
function besideOnLine({ x, y }: Point, box: Box, lines: readonly (readonly Point[])[]): Name[] {
    const { width, height } = HANDLE_LABEL;
    const top = clamp(y - height / 2, 0, box.height - height);
    const sides: Name[] = [x + REACH, x - REACH - width]
        .filter((left) => left >= 0 && left + width <= box.width)
        .map((left) => ({ left, top, width, height, onLine: true }));
    // Within a pixel is alike, so that rounding along a symmetric curve does not choose.
    return sides.sort((a, b) => {
        const more = lengthBehind(lines, a) - lengthBehind(lines, b);
        return Math.abs(more) > 1 ? more : 0;
    });
}

/**
 * The names placed one after another in the given order, each covering no dot and no name placed before it.
 * `crowded` says one of them found no such place and took its first.
 */
function placeInOrder(
    order: readonly number[],
    dots: readonly Point[],
    box: Box,
    lines: readonly (readonly Point[])[]
): { names: Name[]; crowded: boolean } {
    const taken: Rect[] = dots.map(({ x, y }) => ({
        left: x - DOT_REACH,
        top: y - DOT_REACH,
        width: 2 * DOT_REACH,
        height: 2 * DOT_REACH,
    }));
    const drawn = lines.length > 0;
    const covers = (name: Name): boolean => taken.some((other) => meet(space(name), other));
    const isClear = (place: Rect): boolean => !covers(place) && !lines.some((line) => crosses(line, place));

    /** By its dot and clear of the lines; with no such place, on them with a patch. */
    const byLines = (dot: Point, candidates: readonly Rect[]): Name | undefined => {
        const near = candidates.filter((place) => distance(dot, place) <= REACH);
        const clear = near.find(isClear) ?? withinReach(dot, box).find(isClear);
        if (clear) {
            return clear;
        }
        const beside = besideOnLine(dot, box, lines).find((place) => !covers(place));
        if (beside) {
            return beside;
        }
        return withinReach(dot, box)
            .map((place): Name => ({ ...place, onLine: true }))
            .find((place) => !covers(place));
    };

    const names: Name[] = [];
    let crowded = false;
    for (const index of order) {
        const dot = dots[index];
        if (!dot) {
            continue;
        }
        const candidates = places(dot, box, drawn);
        const found = drawn ? byLines(dot, candidates) : candidates.find(isClear);
        const chosen = found ?? candidates[0];
        crowded ||= found === undefined;
        taken.push(space(chosen));
        names[index] = chosen;
    }
    return { names, crowded };
}

/**
 * The names in the dots' order. By lines, where the first name leaves a later one no place, the names are placed
 * in another order.
 */
export function placeHandleLabels(dots: readonly Point[], box: Box, lines: readonly (readonly Point[])[] = []): Name[] {
    const [first = [], ...others] = orders(dots.length);
    const placed = placeInOrder(first, dots, box, lines);
    if (!placed.crowded || lines.length === 0) {
        return placed.names;
    }
    for (const order of others) {
        const again = placeInOrder(order, dots, box, lines);
        if (!again.crowded) {
            return again.names;
        }
    }
    return placed.names;
}
