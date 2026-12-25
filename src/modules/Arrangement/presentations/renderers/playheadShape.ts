/** The playhead line and its glow, decided once for both timeline renderers. */

const LINE_WIDTH_CSS_PX = 1;
/** The standard deviation of the glow's Gaussian falloff. */
const GLOW_SIGMA_CSS_PX = 3;
/** Past this distance a column of the glow is too faint to change a pixel. */
const GLOW_REACH_CSS_PX = 7;

export type PlayheadShape = {
    /** Width of the line in device px. */
    thickness: number;
    /**
     * For each device pixel column outward from the line, on either side, the share of the glow
     * colour's alpha it takes: the 1 px line seen through the glow's Gaussian.
     */
    glow: readonly number[];
};

const shapes = new Map<number, PlayheadShape>();

function createShape(dpr: number): PlayheadShape {
    const thickness = Math.max(1, Math.round(LINE_WIDTH_CSS_PX * dpr));
    const peak = LINE_WIDTH_CSS_PX / (GLOW_SIGMA_CSS_PX * Math.sqrt(2 * Math.PI));
    const glow = Array.from({ length: Math.round(GLOW_REACH_CSS_PX * dpr) }, (_, column) => {
        const distance = (thickness / 2 + column + 0.5) / dpr;
        return peak * Math.exp(-(distance * distance) / (2 * GLOW_SIGMA_CSS_PX * GLOW_SIGMA_CSS_PX));
    });
    return { thickness, glow };
}

/** Built once per device pixel ratio, so a frame only reads it. */
export function getPlayheadShape(dpr: number): PlayheadShape {
    let shape = shapes.get(dpr);
    if (!shape) {
        shape = createShape(dpr);
        shapes.set(dpr, shape);
    }
    return shape;
}
