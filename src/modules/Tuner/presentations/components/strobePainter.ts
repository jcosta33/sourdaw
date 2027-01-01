import { canvasFont } from '#/utils/UI/canvasFont';

export type StrobePaintState = {
    phase: number;
    imageData: ImageData | null;
};

export type StrobeFrame = {
    width: number;
    height: number;
    cents: number;
    active: boolean;
};

export type StrobePhysicalSize = { width: number; height: number };

export type StrobeStripeParams = { phase: number; nearZero: boolean };

export function strobeVelocity(cents: number, active: boolean): number {
    if (!active) {
        return 0;
    }
    return Math.sign(cents) * Math.sqrt(Math.abs(cents)) * 0.15;
}

export function paintStrobeIdle(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    const background = ctx.createLinearGradient(0, 0, 0, height);
    background.addColorStop(0, 'rgb(4,4,6)');
    background.addColorStop(1, 'rgb(2,2,3)');
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, width, height);

    ctx.fillStyle = 'rgba(255,255,255,0.06)';
    ctx.font = canvasFont({ family: 'sans', sizePx: 12 });
    ctx.textAlign = 'center';
    ctx.fillText('Waiting for signal...', width / 2, height / 2);
}

export function resolveStrobeImageData(
    ctx: CanvasRenderingContext2D,
    canvas: HTMLCanvasElement,
    imageData: ImageData | null
): ImageData {
    if (!imageData || imageData.width !== canvas.width || imageData.height !== canvas.height) {
        return ctx.createImageData(canvas.width, canvas.height);
    }
    return imageData;
}

export function paintStrobeStripeField(
    imageData: ImageData,
    physical: StrobePhysicalSize,
    stripe: StrobeStripeParams
): void {
    const data = imageData.data;
    const stripeCount = 24;
    const physicalWidth = physical.width;
    const physicalHeight = physical.height;

    for (let x = 0; x < physicalWidth; x += 1) {
        const u = x / physicalWidth + stripe.phase;
        const t = u * stripeCount;
        const fraction = t - Math.floor(t);
        const intensity = 1 - Math.abs(2 * fraction - 1);
        const powered = intensity ** 2.5;

        const r = stripe.nearZero ? Math.floor(powered * 30) : Math.floor(powered * 210);
        const g = stripe.nearZero ? Math.floor(powered * 220) : Math.floor(powered * 210);
        const b = stripe.nearZero ? Math.floor(powered * 140) : Math.floor(powered * 220);

        for (let y = 0; y < physicalHeight; y += 1) {
            const idx = (y * physicalWidth + x) * 4;
            data[idx] = r;
            data[idx + 1] = g;
            data[idx + 2] = b;
            data[idx + 3] = 255;
        }
    }
}

export function paintStrobeCage(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    ctx.save();
    ctx.shadowColor = 'rgba(52,220,160,0.3)';
    ctx.shadowBlur = 8;
    ctx.strokeStyle = 'rgba(52,220,160,0.35)';
    ctx.lineWidth = 2;
    const cageWidth = width * 0.15;
    ctx.strokeRect(width / 2 - cageWidth / 2, 2, cageWidth, height - 4);
    ctx.restore();
}

export function paintStrobeFrame(
    ctx: CanvasRenderingContext2D,
    canvas: HTMLCanvasElement,
    state: StrobePaintState,
    frame: StrobeFrame
): StrobePaintState {
    const { width, height, cents, active } = frame;
    const velocity = strobeVelocity(cents, active);
    const effectiveVelocity = Math.abs(cents) < 0.1 ? 0 : velocity;
    const phase = state.phase + effectiveVelocity * 0.016;
    if (!active) {
        paintStrobeIdle(ctx, width, height);
        return { phase, imageData: state.imageData };
    }

    const imageData = resolveStrobeImageData(ctx, canvas, state.imageData);
    const absCents = Math.abs(cents);
    paintStrobeStripeField(
        imageData,
        { width: canvas.width, height: canvas.height },
        { phase, nearZero: absCents < 2 }
    );
    ctx.putImageData(imageData, 0, 0);

    if (absCents < 0.5) {
        paintStrobeCage(ctx, width, height);
    }
    return { phase, imageData };
}
