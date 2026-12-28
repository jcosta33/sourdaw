import { type KneadClipState, type NoteBlob, type PitchContour, type PitchPoint } from '#/modules/Knead/stores';
import { canvasFont } from '#/utils/UI/canvasFont';

import {
    KNEAD_ROW_HEIGHT,
    averageKneadPitchCents,
    getKneadPitchLanes,
    resolveKneadContourAverageCents,
} from '../../views/ClipView/knead/kneadEditorModel';
import {
    type SourceWindow,
    getBlobHandleVisibility,
    getVisibleBlobSpan,
    sourceSecondsToX,
} from '../../views/ClipView/kneadWindowGeometry';

export type KneadCanvasFrame = {
    width: number;
    height: number;
    backingWidth: number;
    pixelsPerSecond: number;
    window: SourceWindow;
    kneadState: KneadClipState | undefined;
    contour: PitchContour | undefined;
    hoveredBlobId: string | null;
    draggedBlobId: string | null;
    backgroundColor: string;
    accentColor: string;
    playheadX: number | null;
};

type KneadBlobLayout = {
    blobX: number;
    blobWidth: number;
    y: number;
    highlighted: boolean;
    accentColor: string;
};

const isContourPointHidden = (point: PitchPoint, sourceSeconds: number, window: SourceWindow): boolean =>
    !point.voiced || point.confidence < 0.3 || sourceSeconds < window.startSeconds || sourceSeconds > window.endSeconds;

const drawKneadBackground = (ctx: CanvasRenderingContext2D, frame: KneadCanvasFrame): void => {
    ctx.fillStyle = frame.backgroundColor;
    ctx.fillRect(0, 0, frame.width, frame.height);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.05)';
    ctx.lineWidth = 1;
    const avgCents = resolveKneadContourAverageCents(frame.kneadState);
    for (const lane of getKneadPitchLanes(frame.height, avgCents)) {
        const y = lane.centerY + KNEAD_ROW_HEIGHT / 2;
        if (y < 0 || y > frame.height) {
            continue;
        }
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(frame.width, y);
        ctx.stroke();
    }
};

const drawKneadContour = (ctx: CanvasRenderingContext2D, frame: KneadCanvasFrame): void => {
    const { contour, window, kneadState } = frame;
    if (!contour || contour.points.length === 0) {
        return;
    }
    const avgCents = resolveKneadContourAverageCents(kneadState);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.15)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    let first = true;
    for (const point of contour.points) {
        const sourceSeconds = point.time_ms / 1000;
        if (isContourPointHidden(point, sourceSeconds, window)) {
            first = true;
            continue;
        }
        const px = sourceSecondsToX(sourceSeconds, window.startSeconds, frame.pixelsPerSecond);
        const midiNote = 69 + 12 * Math.log2(point.frequency_hz / 440);
        const cents = midiNote * 100;
        const py = frame.height / 2 - ((cents - avgCents) / 100) * KNEAD_ROW_HEIGHT;
        if (first) {
            ctx.moveTo(px, py);
            first = false;
        } else {
            ctx.lineTo(px, py);
        }
    }
    ctx.stroke();
};

const drawKneadEmptyMessage = (ctx: CanvasRenderingContext2D, frame: KneadCanvasFrame): void => {
    ctx.fillStyle = 'rgba(255,255,255,0.4)';
    ctx.font = canvasFont({ family: 'sans', sizePx: 12 });
    ctx.textAlign = 'center';
    ctx.fillText('No pitch data analyzed.', frame.width / 2, frame.height / 2);
};

const drawKneadBlobCurve = (ctx: CanvasRenderingContext2D, blob: NoteBlob, layout: KneadBlobLayout): void => {
    ctx.strokeStyle = layout.highlighted ? layout.accentColor : '#ffffff';
    ctx.lineWidth = 1.5;
    ctx.globalAlpha = 1.0;
    ctx.beginPath();
    const step = layout.blobWidth / blob.pitchCurveCents.length;
    for (let index = 0; index < blob.pitchCurveCents.length; index++) {
        const px = layout.blobX + index * step;
        const py = layout.y - ((blob.pitchCurveCents[index] || 0) / 100) * KNEAD_ROW_HEIGHT;
        if (index === 0) {
            ctx.moveTo(px, py);
        } else {
            ctx.lineTo(px, py);
        }
    }
    ctx.stroke();
};

const drawKneadBlobHandles = (
    ctx: CanvasRenderingContext2D,
    frame: KneadCanvasFrame,
    blob: NoteBlob,
    layout: KneadBlobLayout
): void => {
    ctx.globalAlpha = 1.0;
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1;
    const handles = getBlobHandleVisibility(blob, frame.window);
    if (handles.pitch) {
        const centerX = layout.blobX + layout.blobWidth / 2;
        ctx.beginPath();
        ctx.arc(centerX, layout.y - KNEAD_ROW_HEIGHT / 2 + 2, 3, 0, Math.PI * 2);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(centerX, layout.y + KNEAD_ROW_HEIGHT / 2 - 2, 3, 0, Math.PI * 2);
        ctx.stroke();
    }
    if (handles.left) {
        ctx.beginPath();
        ctx.moveTo(layout.blobX + 2, layout.y - 4);
        ctx.lineTo(layout.blobX + 2, layout.y + 4);
        ctx.stroke();
    }
    if (handles.right) {
        ctx.beginPath();
        ctx.moveTo(layout.blobX + layout.blobWidth - 2, layout.y - 4);
        ctx.lineTo(layout.blobX + layout.blobWidth - 2, layout.y + 4);
        ctx.stroke();
    }
};

const drawKneadBlob = (
    ctx: CanvasRenderingContext2D,
    frame: KneadCanvasFrame,
    blob: NoteBlob,
    avgCents: number
): void => {
    if (!blob.pitchCenterCents) {
        return;
    }
    const visibleSpan = getVisibleBlobSpan(blob, frame.window, frame.pixelsPerSecond);
    if (!visibleSpan) {
        return;
    }
    const blobX = sourceSecondsToX(blob.startTime, frame.window.startSeconds, frame.pixelsPerSecond);
    const blobWidth = (blob.endTime - blob.startTime) * frame.pixelsPerSecond;
    const y = frame.height / 2 - ((blob.pitchCenterCents - avgCents) / 100) * KNEAD_ROW_HEIGHT;
    const isHovered = frame.hoveredBlobId === blob.id;
    const isDragged = frame.draggedBlobId === blob.id;
    const highlighted = isDragged || isHovered;
    const layout: KneadBlobLayout = {
        blobX,
        blobWidth,
        y,
        highlighted,
        accentColor: frame.accentColor,
    };
    ctx.fillStyle = highlighted ? '#ffffff' : frame.accentColor;
    ctx.globalAlpha = blob.voicedConfidence > 0.5 ? 0.8 : 0.3;
    ctx.beginPath();
    ctx.roundRect(visibleSpan.x, y - KNEAD_ROW_HEIGHT / 2 + 2, visibleSpan.width, KNEAD_ROW_HEIGHT - 4, 6);
    ctx.fill();
    if (blob.pitchCurveCents.length > 0) {
        drawKneadBlobCurve(ctx, blob, layout);
    }
    if (highlighted) {
        drawKneadBlobHandles(ctx, frame, blob, layout);
    }
};

const drawKneadBlobs = (ctx: CanvasRenderingContext2D, frame: KneadCanvasFrame): void => {
    const { kneadState } = frame;
    if (!kneadState || kneadState.blobs.length === 0) {
        drawKneadEmptyMessage(ctx, frame);
        return;
    }
    const avgCents = averageKneadPitchCents(kneadState.blobs);
    for (const blob of kneadState.blobs) {
        drawKneadBlob(ctx, frame, blob, avgCents);
    }
};

const drawKneadPlayhead = (ctx: CanvasRenderingContext2D, frame: KneadCanvasFrame): void => {
    if (frame.playheadX === null) {
        return;
    }
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(frame.playheadX, 0);
    ctx.lineTo(frame.playheadX, frame.height);
    ctx.stroke();
};

export const drawKneadCanvas = (ctx: CanvasRenderingContext2D, frame: KneadCanvasFrame): void => {
    ctx.setTransform(frame.backingWidth / frame.width, 0, 0, 1, 0, 0);
    drawKneadBackground(ctx, frame);
    drawKneadContour(ctx, frame);
    drawKneadBlobs(ctx, frame);
    drawKneadPlayhead(ctx, frame);
};
