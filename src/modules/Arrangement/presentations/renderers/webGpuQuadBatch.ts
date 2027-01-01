/**
 * The vertex data of one WebGPU frame. The array grows, up to a ceiling, when a frame needs more
 * than any before it, and keeps its size; writing a quad otherwise allocates nothing.
 *
 * Ink and line width are state, as on a Canvas context: they stay set for every shape that follows,
 * so each group of shapes sets its own before it draws.
 */

import { type Rgba } from '#/utils/UI/signalInk';

/** Floats per vertex: xy (2) + rgba (4). */
export const FLOATS_PER_VERTEX = 6;
/** 2 triangles per quad. */
export const VERTICES_PER_QUAD = 6;
const FLOATS_PER_QUAD = VERTICES_PER_QUAD * FLOATS_PER_VERTEX;
export const BYTES_PER_QUAD = FLOATS_PER_QUAD * Float32Array.BYTES_PER_ELEMENT;

/** What the next quad is written with. */
type Pen = {
    data: Float32Array<ArrayBuffer>;
    /** The float the next vertex is written at. */
    at: number;
    width: number;
    height: number;
    from: Rgba;
    to: Rgba;
    /** How far from `from` to `to` the colour of the top and of the bottom corners lies. */
    topBlend: number;
    bottomBlend: number;
    alpha: number;
    thickness: number;
    /** The first float of the quad whose edges are being written, or -1 when it is not written. */
    quadAt: number;
};

const NO_INK: Rgba = [0, 0, 0, 0];

function writeVertex(pen: Pen, x: number, y: number, blend: number): void {
    const { data, at, from, to } = pen;
    // Pixels to NDC (WebGPU: Y+ is up).
    data[at] = (x / pen.width) * 2 - 1;
    data[at + 1] = 1 - (y / pen.height) * 2;
    data[at + 2] = from[0] + (to[0] - from[0]) * blend;
    data[at + 3] = from[1] + (to[1] - from[1]) * blend;
    data[at + 4] = from[2] + (to[2] - from[2]) * blend;
    data[at + 5] = (from[3] + (to[3] - from[3]) * blend) * pen.alpha;
    pen.at = at + FLOATS_PER_VERTEX;
}

/** How many quads there have been, and how many more there is room for. */
function createQuadRoom(ceiling: number) {
    let count = 0;
    let limit = ceiling;
    let dropped = false;
    let counting = false;

    return {
        get count(): number {
            return count;
        },
        get limit(): number {
            return limit;
        },
        /** Whether a quad was refused since the last `limitTo` or `rewind`. */
        get dropped(): boolean {
            return dropped;
        },
        /** Counts one quad and gives its place, or -1 when it is not to be written. */
        claim(): number {
            if (count >= limit) {
                dropped = true;
                return -1;
            }
            const place = counting ? -1 : count;
            count++;
            return place;
        },
        reset(): void {
            count = 0;
            limit = ceiling;
            dropped = false;
            counting = false;
        },
        /** Refuse quads past `quads` in total, keeping the rest for later geometry. */
        limitTo(quads: number): void {
            limit = Math.max(0, Math.min(ceiling, quads));
            dropped = false;
            counting = false;
        },
        /** Until the next `limitTo`, count quads without writing or refusing any. */
        countOnly(): void {
            limit = Number.POSITIVE_INFINITY;
            counting = true;
        },
        rewind(toCount: number): void {
            count = toCount;
            dropped = false;
        },
    };
}

/** The shapes a batch writes, each with the pen's ink. */
function createQuadShapes(pen: Pen, room: ReturnType<typeof createQuadRoom>, ceiling: number) {
    function grow(): void {
        const capacity = Math.min(ceiling, (pen.data.length / FLOATS_PER_QUAD) * 2);
        const grown = new Float32Array(capacity * FLOATS_PER_QUAD);
        grown.set(pen.data);
        pen.data = grown;
    }

    /** Starts a quad with its two top corners. `bottomEdge` must follow and finish it. */
    function topEdge(leftX: number, leftY: number, rightX: number, rightY: number): void {
        const place = room.claim();
        if (place < 0) {
            pen.quadAt = -1;
            return;
        }
        pen.quadAt = place * FLOATS_PER_QUAD;
        if (pen.quadAt >= pen.data.length) {
            grow();
        }
        // The two triangles are vertices 0 to 2 and 3 to 5; the top corners are 0, 1 and 3.
        pen.at = pen.quadAt;
        writeVertex(pen, leftX, leftY, pen.topBlend);
        writeVertex(pen, rightX, rightY, pen.topBlend);
        pen.at = pen.quadAt + 3 * FLOATS_PER_VERTEX;
        writeVertex(pen, rightX, rightY, pen.topBlend);
    }

    function bottomEdge(leftX: number, leftY: number, rightX: number, rightY: number): void {
        if (pen.quadAt < 0) {
            return;
        }
        pen.at = pen.quadAt + 2 * FLOATS_PER_VERTEX;
        writeVertex(pen, leftX, leftY, pen.bottomBlend);
        pen.at = pen.quadAt + 4 * FLOATS_PER_VERTEX;
        writeVertex(pen, rightX, rightY, pen.bottomBlend);
        writeVertex(pen, leftX, leftY, pen.bottomBlend);
    }

    function rect(x1: number, y1: number, x2: number, y2: number): void {
        topEdge(x1, y1, x2, y1);
        bottomEdge(x1, y2, x2, y2);
    }

    /** A straight stroke of the set width in any direction. */
    function line(x1: number, y1: number, x2: number, y2: number): void {
        const length = Math.hypot(x2 - x1, y2 - y1);
        if (length === 0) {
            return;
        }
        const nx = (-(y2 - y1) / length) * (pen.thickness / 2);
        const ny = ((x2 - x1) / length) * (pen.thickness / 2);
        topEdge(x1 - nx, y1 - ny, x2 - nx, y2 - ny);
        bottomEdge(x1 + nx, y1 + ny, x2 + nx, y2 + ny);
    }

    return { rect, line, topEdge, bottomEdge };
}

function createInkSetters(pen: Pen) {
    return {
        /** One colour for the shapes that follow. */
        ink(color: Rgba, alpha = 1): void {
            pen.from = color;
            pen.to = color;
            pen.topBlend = 0;
            pen.bottomBlend = 0;
            pen.alpha = alpha;
        },
        /** Two colours for the shapes that follow, which `blend` shares between their edges. */
        gradient(from: Rgba, to: Rgba, alpha: number): void {
            pen.from = from;
            pen.to = to;
            pen.alpha = alpha;
        },
        /** The alpha of the ink or gradient already set. */
        alpha(value: number): void {
            pen.alpha = value;
        },
        blend(top: number, bottom: number): void {
            pen.topBlend = top;
            pen.bottomBlend = bottom;
        },
        lineWidth(thickness: number): void {
            pen.thickness = thickness;
        },
    };
}

export type QuadBatch = ReturnType<typeof createQuadBatch>;

export function createQuadBatch(initialCapacity: number, ceiling: number) {
    const room = createQuadRoom(ceiling);
    const pen: Pen = {
        data: new Float32Array(Math.min(initialCapacity, ceiling) * FLOATS_PER_QUAD),
        at: 0,
        width: 1,
        height: 1,
        from: NO_INK,
        to: NO_INK,
        topBlend: 0,
        bottomBlend: 0,
        alpha: 1,
        thickness: 1,
        quadAt: -1,
    };

    return {
        ceiling,
        ...createQuadShapes(pen, room, ceiling),
        ...createInkSetters(pen),
        get data(): Float32Array<ArrayBuffer> {
            return pen.data;
        },
        get count(): number {
            return room.count;
        },
        get limit(): number {
            return room.limit;
        },
        get dropped(): boolean {
            return room.dropped;
        },
        begin(canvasWidth: number, canvasHeight: number): void {
            pen.width = canvasWidth;
            pen.height = canvasHeight;
            room.reset();
        },
        limitTo: room.limitTo,
        countOnly: room.countOnly,
        rewind: room.rewind,
    };
}
