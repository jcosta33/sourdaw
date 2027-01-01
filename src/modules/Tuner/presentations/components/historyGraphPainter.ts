import { canvasFont } from '#/utils/UI/canvasFont';

import { HISTORY_GRAPH_WINDOW, readHistorySample, type HistoryState } from './historyGraphModel';

export type HistoryBounds = { left: number; right: number; top: number; bottom: number };

export type HistorySize = { width: number; height: number };

export function drawHistoryTrace(
    ctx: CanvasRenderingContext2D,
    historyLength: number,
    readHistory: (index: number) => number,
    { left, right, top, bottom }: HistoryBounds
): void {
    if (historyLength >= 2) {
        // Single shadowed trace of the pitch history. A previous revision walked
        // this same moveTo/lineTo path twice (a shadowed pass then a plain pass),
        // doubling per-frame path cost for a barely-perceptible second stroke; the
        // shadowed pass alone carries the glow and the visible line.
        ctx.save();
        ctx.shadowColor = 'rgba(130,200,220,0.3)';
        ctx.shadowBlur = 4;
        ctx.strokeStyle = 'rgba(140,200,220,0.7)';
        ctx.fillStyle = 'rgba(140,200,220,0.7)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        let drawing = false;
        for (let index = 0; index < historyLength; index += 1) {
            const value = readHistory(index);
            if (!Number.isFinite(value)) {
                drawing = false;
                continue;
            }
            const x =
                left + ((HISTORY_GRAPH_WINDOW - historyLength + index) / (HISTORY_GRAPH_WINDOW - 1)) * (right - left);
            const clamped = Math.max(-50, Math.min(50, value));
            const y = (top + bottom) / 2 - (clamped / 50) * ((bottom - top) / 2);
            if (drawing) {
                ctx.lineTo(x, y);
            } else {
                ctx.moveTo(x, y);
                ctx.fillRect(x - 1, y - 1, 2, 2);
                drawing = true;
            }
        }
        ctx.stroke();
        ctx.restore();
    }
}

export function drawHistoryGrid(
    ctx: CanvasRenderingContext2D,
    { width, height }: HistorySize,
    { left, right, top, bottom }: HistoryBounds
): void {
    const background = ctx.createLinearGradient(0, 0, 0, height);
    background.addColorStop(0, 'rgb(8,8,11)');
    background.addColorStop(1, 'rgb(4,4,6)');
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, width, height);

    ctx.strokeStyle = 'rgba(255,255,255,0.03)';
    ctx.lineWidth = 0.5;
    for (const fraction of [0.25, 0.75]) {
        ctx.beginPath();
        ctx.moveTo(left, top + (bottom - top) * fraction);
        ctx.lineTo(right, top + (bottom - top) * fraction);
        ctx.stroke();
    }

    ctx.strokeStyle = 'rgba(52,220,160,0.15)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(left, (top + bottom) / 2);
    ctx.lineTo(right, (top + bottom) / 2);
    ctx.stroke();
}

export function drawHistoryLabels(
    ctx: CanvasRenderingContext2D,
    { left, right, top, bottom }: HistoryBounds,
    height: number
): void {
    ctx.font = canvasFont({ family: 'sans', sizePx: 14 });
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.textAlign = 'left';
    ctx.fillText('+50¢', 2, top + 5);
    ctx.fillText('0¢', 2, (top + bottom) / 2 + 5);
    ctx.fillText('−50¢', 2, bottom + 5);
    ctx.textAlign = 'right';
    ctx.fillText('now', right, height - 2);
    ctx.textAlign = 'left';
    ctx.fillText('−5s', left, height - 2);
}

export function paintHistorySnapshot(ctx: CanvasRenderingContext2D, state: HistoryState, size: HistorySize): void {
    const historyLength = Math.min(state.position, HISTORY_GRAPH_WINDOW);
    const position = state.position;
    const history = state.history;
    const readHistory = (index: number): number => readHistorySample(history, position, historyLength, index);

    const left = 42;
    const right = size.width - 4;
    const top = 14;
    const bottom = size.height - 20;
    const bounds = { left, right, top, bottom };
    drawHistoryGrid(ctx, { width: size.width, height: size.height }, bounds);
    drawHistoryTrace(ctx, historyLength, readHistory, bounds);
    drawHistoryLabels(ctx, bounds, size.height);
}
