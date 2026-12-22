/**
 * The vertex data of one WebGPU frame. The array grows, up to a ceiling, when a frame needs more
 * than any before it, and keeps its size; writing a quad otherwise allocates nothing.
 */

import { type Rgba } from '#/utils/UI/signalInk';

/** Floats per vertex: xy (2) + rgba (4). */
export const FLOATS_PER_VERTEX = 6;
/** 2 triangles per quad. */
export const VERTICES_PER_QUAD = 6;
const FLOATS_PER_QUAD = VERTICES_PER_QUAD * FLOATS_PER_VERTEX;
export const BYTES_PER_QUAD = FLOATS_PER_QUAD * Float32Array.BYTES_PER_ELEMENT;

export type QuadBatch = ReturnType<typeof createQuadBatch>;

export function createQuadBatch(initialCapacity: number, ceiling: number) {
    let data = new Float32Array(Math.min(initialCapacity, ceiling) * FLOATS_PER_QUAD);
    let width = 1;
    let height = 1;
    let count = 0;
    let limit = ceiling;
    let dropped = false;
    let counting = false;

    function grow(): void {
        const capacity = Math.min(ceiling, (data.length / FLOATS_PER_QUAD) * 2);
        const grown = new Float32Array(capacity * FLOATS_PER_QUAD);
        grown.set(data);
        data = grown;
    }

    function vertex(offset: number, x: number, y: number, from: Rgba, to: Rgba, blend: number, alpha: number): void {
        // Pixels to NDC (WebGPU: Y+ is up).
        data[offset] = (x / width) * 2 - 1;
        data[offset + 1] = 1 - (y / height) * 2;
        data[offset + 2] = from[0] + (to[0] - from[0]) * blend;
        data[offset + 3] = from[1] + (to[1] - from[1]) * blend;
        data[offset + 4] = from[2] + (to[2] - from[2]) * blend;
        data[offset + 5] = (from[3] + (to[3] - from[3]) * blend) * alpha;
    }

    /**
     * Four corners in pixels. The top corners take the colour `topBlend` of the way from `from`
     * to `to`, the bottom corners `bottomBlend`.
     */
    function quad(
        topLeftX: number,
        topLeftY: number,
        topRightX: number,
        topRightY: number,
        bottomLeftX: number,
        bottomLeftY: number,
        bottomRightX: number,
        bottomRightY: number,
        from: Rgba,
        to: Rgba,
        topBlend: number,
        bottomBlend: number,
        alpha: number
    ): void {
        if (count >= limit) {
            dropped = true;
            return;
        }
        if (counting) {
            count++;
            return;
        }
        const base = count * FLOATS_PER_QUAD;
        if (base >= data.length) {
            grow();
        }
        vertex(base, topLeftX, topLeftY, from, to, topBlend, alpha);
        vertex(base + 6, topRightX, topRightY, from, to, topBlend, alpha);
        vertex(base + 12, bottomLeftX, bottomLeftY, from, to, bottomBlend, alpha);
        vertex(base + 18, topRightX, topRightY, from, to, topBlend, alpha);
        vertex(base + 24, bottomRightX, bottomRightY, from, to, bottomBlend, alpha);
        vertex(base + 30, bottomLeftX, bottomLeftY, from, to, bottomBlend, alpha);
        count++;
    }

    function rect(x1: number, y1: number, x2: number, y2: number, color: Rgba, alpha = 1): void {
        quad(x1, y1, x2, y1, x1, y2, x2, y2, color, color, 0, 0, alpha);
    }

    /** A straight stroke of the given thickness in any direction. */
    function line(x1: number, y1: number, x2: number, y2: number, thickness: number, color: Rgba, alpha = 1): void {
        const length = Math.hypot(x2 - x1, y2 - y1);
        if (length === 0) {
            return;
        }
        const nx = (-(y2 - y1) / length) * (thickness / 2);
        const ny = ((x2 - x1) / length) * (thickness / 2);
        quad(x1 - nx, y1 - ny, x2 - nx, y2 - ny, x1 + nx, y1 + ny, x2 + nx, y2 + ny, color, color, 0, 0, alpha);
    }

    return {
        ceiling,
        quad,
        rect,
        line,
        get data(): Float32Array<ArrayBuffer> {
            return data;
        },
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
        begin(canvasWidth: number, canvasHeight: number): void {
            width = canvasWidth;
            height = canvasHeight;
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
