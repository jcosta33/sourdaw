import { resolveToken } from '#/utils/UI/resolveToken';

import {
    buildNeedleHistorySegments,
    DIAL_HEIGHT,
    DIAL_WIDTH,
    NEEDLE_FIELD_RADIUS,
    NEEDLE_HUB_RADIUS,
    NEEDLE_RIM_RADIUS,
    type NeedleHistoryEntry,
    type NeedleZone,
    polarToDialPoint,
} from './needleHistoryModel';

export type NeedleCanvasFrame = {
    entries: readonly NeedleHistoryEntry[];
    nowMs: number;
    cents: number;
    active: boolean;
};

type NeedleCanvasPalette = Record<NeedleZone, string> & { needle: string };

export function resolveNeedlePalette(): NeedleCanvasPalette {
    return {
        tight: resolveToken('--color-device-scoring', '#bbcd93'),
        usable: resolveToken('--color-part-amber', '#cda75a'),
        far: resolveToken('--color-part-red', '#eb7e63'),
        needle: resolveToken('--color-text-primary', '#f0ece7'),
    };
}

export function paintNeedleCanvas(ctx: CanvasRenderingContext2D, frame: NeedleCanvasFrame): void {
    ctx.clearRect(0, 0, DIAL_WIDTH, DIAL_HEIGHT);

    const palette = resolveNeedlePalette();
    const segments = buildNeedleHistorySegments(frame.entries, frame.nowMs);
    ctx.lineCap = 'round';
    for (const segment of segments) {
        ctx.strokeStyle = palette[segment.zone];
        ctx.lineWidth = segment.lineWidth;
        ctx.beginPath();
        ctx.moveTo(segment.x1, segment.y1);
        ctx.lineTo(segment.x2, segment.y2);
        ctx.stroke();
    }

    if (!frame.active) {
        return;
    }

    const hub = polarToDialPoint(frame.cents, NEEDLE_HUB_RADIUS);
    const field = polarToDialPoint(frame.cents, NEEDLE_FIELD_RADIUS);
    const rim = polarToDialPoint(frame.cents, NEEDLE_RIM_RADIUS);
    ctx.lineCap = 'butt';
    ctx.strokeStyle = palette.needle;

    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(hub.x, hub.y);
    ctx.lineTo(field.x, field.y);
    ctx.stroke();

    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(field.x, field.y);
    ctx.lineTo(rim.x, rim.y);
    ctx.stroke();
}
