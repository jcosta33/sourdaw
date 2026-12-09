/**
 * The loop pass a frame falls in, counted in whole passes: integer floor
 * division of two frame counts. A float quotient can round up across a whole
 * number when the dividend sits one frame under a multiple, so the quotient is
 * corrected against the exact products, which stay integers.
 */
export function floorDivideFrames(frames: number, byFrames: number): number {
    const quotient = Math.floor(frames / byFrames);
    if (quotient * byFrames > frames) {
        return quotient - 1;
    }
    if ((quotient + 1) * byFrames <= frames) {
        return quotient + 1;
    }
    return quotient;
}
