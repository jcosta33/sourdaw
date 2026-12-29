import { canvasFont } from '#/utils/UI/canvasFont';

export type NeedleGeometry = { centerX: number; centerY: number; radius: number };

export type NeedleFrame = {
    width: number;
    height: number;
    cents: number;
    active: boolean;
    confidence: number;
};

export function drawNeedleScale(
    ctx: CanvasRenderingContext2D,
    { centerX, centerY, radius }: NeedleGeometry,
    angleForCents: (value: number) => number
): void {
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(centerX, centerY, radius, angleForCents(-50), angleForCents(50));
    ctx.stroke();
    ctx.font = canvasFont({ family: 'sans', sizePx: 12 });
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = 'white';
    for (const value of [-50, -25, 0, 25, 50]) {
        const angle = angleForCents(value);
        ctx.beginPath();
        ctx.moveTo(centerX + Math.cos(angle) * (radius - 6), centerY + Math.sin(angle) * (radius - 6));
        ctx.lineTo(centerX + Math.cos(angle) * (radius + 4), centerY + Math.sin(angle) * (radius + 4));
        ctx.stroke();
        ctx.fillText(
            value > 0 ? `+${value}` : `${value}`,
            centerX + Math.cos(angle) * (radius + 18),
            centerY + Math.sin(angle) * (radius + 18)
        );
    }
}

export function drawNeedleZones(
    ctx: CanvasRenderingContext2D,
    { centerX, centerY, radius }: NeedleGeometry,
    maxAngle: number
): void {
    const zones = [
        { range: 2, color: 'rgba(52,220,160,0.18)' },
        { range: 10, color: 'rgba(255,210,30,0.12)' },
        { range: 50, color: 'rgba(255,100,100,0.08)' },
    ];

    for (const zone of zones) {
        const zoneAngle = (zone.range / 50) * maxAngle;
        ctx.fillStyle = zone.color;
        ctx.beginPath();
        ctx.moveTo(centerX, centerY);
        ctx.arc(centerX, centerY, radius + 5, Math.PI * 1.5 - zoneAngle, Math.PI * 1.5 + zoneAngle, false);
        ctx.closePath();
        ctx.fill();
    }
}

export function drawNeedlePointer(
    ctx: CanvasRenderingContext2D,
    { centerX, centerY, radius }: NeedleGeometry,
    { cents, confidence }: { cents: number; confidence: number },
    angleForCents: (value: number) => number
): void {
    const angle = angleForCents(Math.max(-50, Math.min(50, cents)));
    const needleLength = radius * 0.9;
    const needleX = centerX + Math.cos(angle) * needleLength;
    const needleY = centerY + Math.sin(angle) * needleLength;

    ctx.save();
    ctx.shadowColor = 'rgba(255,255,255,0.25)';
    ctx.shadowBlur = 6;
    ctx.strokeStyle = `rgba(255,255,255,${0.35 + confidence * 0.65})`;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(centerX, centerY);
    ctx.lineTo(needleX, needleY);
    ctx.stroke();
    ctx.restore();

    ctx.save();
    ctx.shadowColor = 'rgba(255,255,255,0.5)';
    ctx.shadowBlur = 8;
    ctx.fillStyle = 'white';
    ctx.beginPath();
    ctx.arc(needleX, needleY, 3, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
}

export function drawNeedleHub(ctx: CanvasRenderingContext2D, { centerX, centerY }: NeedleGeometry): void {
    ctx.fillStyle = 'rgba(255,255,255,0.35)';
    ctx.beginPath();
    ctx.arc(centerX, centerY, 4, 0, Math.PI * 2);
    ctx.fill();
}

export function paintNeedleFrame(ctx: CanvasRenderingContext2D, frame: NeedleFrame): void {
    const { width, height, cents, active, confidence } = frame;
    const centerX = width / 2;
    const centerY = height * 0.85;
    // Reserve the label's ascent above the center tick at compact widths.
    const radius = Math.min(height * 0.7, centerY - 26);
    const maxAngle = Math.PI * 0.4;
    const angleForCents = (value: number): number => Math.PI * 1.5 + (value / 50) * maxAngle;

    ctx.fillStyle = 'rgb(12,14,18)';
    ctx.fillRect(0, 0, width, height);
    if (radius <= 0) {
        return;
    }
    const geometry = { centerX, centerY, radius };
    drawNeedleScale(ctx, geometry, angleForCents);
    drawNeedleZones(ctx, geometry, maxAngle);
    if (active) {
        drawNeedlePointer(ctx, geometry, { cents, confidence }, angleForCents);
    }
    drawNeedleHub(ctx, geometry);
}
