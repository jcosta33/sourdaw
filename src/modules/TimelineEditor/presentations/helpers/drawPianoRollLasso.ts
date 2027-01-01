import { resolveToken } from '#/utils/UI/resolveToken';

import { type PianoRollLassoPath } from './pianoRollConstants';

export function drawPianoRollLasso(ctx: CanvasRenderingContext2D, path: PianoRollLassoPath | null): void {
    if (!path || path.length < 2) {
        return;
    }
    ctx.save();
    ctx.strokeStyle = resolveToken('--color-piano-roll-ink', '#f0ece7');
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    let isFirstPoint = true;
    for (const point of path) {
        if (isFirstPoint) {
            ctx.moveTo(point.x, point.y);
            isFirstPoint = false;
        } else {
            ctx.lineTo(point.x, point.y);
        }
    }
    ctx.stroke();
    ctx.restore();
}
