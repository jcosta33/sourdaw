/** Largest device ratio a screen canvas renders at; above 2 the cost outgrows the sharpness gain. */
const MAX_DEVICE_RATIO = 2;

/** The device ratio a screen canvas renders at: the window's, capped at 2. */
export const screenDeviceRatio = (): number => Math.min(window.devicePixelRatio || 1, MAX_DEVICE_RATIO);

/**
 * Sizes a screen canvas for the device's pixel density. The backing store is the
 * CSS size times the capped ratio, the CSS size is pinned on the element, and the
 * context is scaled so drawing code keeps working in CSS pixels. Call once per
 * effect run (and on resize), never per frame: assigning the backing size clears
 * the context.
 */
export const sizeScreenCanvas = (
    canvas: HTMLCanvasElement,
    ctx: CanvasRenderingContext2D,
    width: number,
    height: number
): void => {
    const ratio = screenDeviceRatio();
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
};
