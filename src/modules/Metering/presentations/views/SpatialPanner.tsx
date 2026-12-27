/**
 * Spatial Audio Panner component.
 * 2D top-down view with a draggable dot representing the audio source position.
 * Listener is at the center. Shows azimuth circle, distance rings, and L/R labels.
 */
import {
    type KeyboardEvent as ReactKeyboardEvent,
    type MouseEvent,
    type ReactElement,
    useEffect,
    useRef,
    useState,
} from 'react';

import { useFontRevision } from '#/components/useFontRevision';
import { useThemeRevision } from '#/components/useThemeRevision';

import { sizeScreenCanvas } from '../renderers/screenCanvas';
import { SCREEN_INSET_PX, screenColor, screenLabelFont } from '../renderers/screenPalette';

import { ScreenFrame } from './ScreenFrame';

/** Keyboard azimuth step in degrees — the slider's aria contract is operable via arrows. */
const AZIMUTH_KEYBOARD_STEP_DEGREES = 15;

/** Inset of the edge labels from the outer ring, in pixels. */
const LABEL_INSET = 2;

type SpatialPannerProps = {
    size?: number;
    /** Initial azimuth in degrees (0 = front, 90 = right, -90 = left, 180 = behind) */
    azimuth?: number;
    /** Initial distance 0-1 (0 = center, 1 = edge) */
    distance?: number;
    onChange?: (azimuth: number, distance: number) => void;
    color?: string;
};

export const SpatialPanner = ({
    size = 120,
    azimuth: initialAzimuth = 0,
    distance: initialDistance = 0.5,
    onChange,
    color,
}: SpatialPannerProps): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const [azimuth, setAzimuth] = useState(initialAzimuth);
    const [distance, setDistance] = useState(initialDistance);
    const dragging = useRef(false);
    // Repaints the draw effect on a theme switch. The source stays in its state, so it does not move.
    const themeRevision = useThemeRevision();
    // Repaints the draw effect when a web font loads, so labels drawn in a fallback are redrawn.
    const fontRevision = useFontRevision();

    const cx = size / 2;
    const cy = size / 2;
    const maxRadius = size * 0.42;

    // Sized on size changes only: the draw effect below reruns on every source move.
    useEffect(() => {
        const canvas = canvasRef.current;
        const ctx = canvas?.getContext('2d');
        if (canvas && ctx) {
            sizeScreenCanvas(canvas, ctx, size, size);
        }
    }, [size]);

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return;
        }

        const labelFont = screenLabelFont();

        ctx.globalAlpha = 1;
        ctx.fillStyle = screenColor.bed();
        ctx.fillRect(0, 0, size, size);

        // Distance rings and crosshair; the outer ring is the panner's edge and reads stronger.
        ctx.lineWidth = 1;
        ctx.strokeStyle = screenColor.grid();
        for (const r of [0.25, 0.5, 0.75]) {
            ctx.beginPath();
            ctx.arc(cx, cy, maxRadius * r, 0, Math.PI * 2);
            ctx.stroke();
        }
        ctx.beginPath();
        ctx.moveTo(cx - maxRadius, cy);
        ctx.lineTo(cx + maxRadius, cy);
        ctx.moveTo(cx, cy - maxRadius);
        ctx.lineTo(cx, cy + maxRadius);
        ctx.stroke();

        ctx.strokeStyle = screenColor.gridStrong();
        ctx.beginPath();
        ctx.arc(cx, cy, maxRadius, 0, Math.PI * 2);
        ctx.stroke();

        // Listener dot at the centre.
        ctx.fillStyle = screenColor.label();
        ctx.beginPath();
        ctx.arc(cx, cy, 3, 0, Math.PI * 2);
        ctx.fill();

        // Source position
        const sourceColor = color ?? screenColor.trace();
        const rad = ((azimuth - 90) * Math.PI) / 180;
        const sx = cx + Math.cos(rad) * maxRadius * distance;
        const sy = cy + Math.sin(rad) * maxRadius * distance;

        // Line from centre to source
        ctx.globalAlpha = 0.4;
        ctx.strokeStyle = sourceColor;
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(sx, sy);
        ctx.stroke();

        // Source halo
        ctx.globalAlpha = 0.15;
        ctx.fillStyle = sourceColor;
        ctx.beginPath();
        ctx.arc(sx, sy, 10, 0, Math.PI * 2);
        ctx.fill();

        // Source dot
        ctx.globalAlpha = 1;
        ctx.beginPath();
        ctx.arc(sx, sy, 5, 0, Math.PI * 2);
        ctx.fill();

        // Labels sit just inside the outer ring, each anchored to its own edge. Drawn last
        // so the source line, halo and dot never cross them.
        ctx.globalAlpha = 1;
        ctx.fillStyle = screenColor.label();
        ctx.font = labelFont;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.fillText('F', cx, cy - maxRadius + LABEL_INSET);
        ctx.textBaseline = 'bottom';
        ctx.fillText('B', cx, cy + maxRadius - LABEL_INSET);
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText('L', cx - maxRadius + LABEL_INSET, cy);
        ctx.textAlign = 'right';
        ctx.fillText('R', cx + maxRadius - LABEL_INSET, cy);

        // Readouts sit in the top corners, clear of the bottom-edge "B" label.
        ctx.textBaseline = 'top';
        ctx.textAlign = 'left';
        ctx.fillText(`${azimuth.toFixed(0)}°`, SCREEN_INSET_PX, SCREEN_INSET_PX);
        ctx.textAlign = 'right';
        ctx.fillText(`${(distance * 100).toFixed(0)}%`, size - SCREEN_INSET_PX, SCREEN_INSET_PX);
    }, [azimuth, distance, size, color, cx, cy, maxRadius, themeRevision, fontRevision]);

    const handlePointer = (event: MouseEvent<HTMLCanvasElement>): void => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return;
        }
        const rect = canvas.getBoundingClientRect();
        const mx = event.clientX - rect.left - cx;
        const my = event.clientY - rect.top - cy;

        const newDist = Math.min(1, Math.sqrt(mx * mx + my * my) / maxRadius);
        const newAz = ((Math.atan2(my, mx) * 180) / Math.PI + 90 + 360) % 360;
        const normalizedAz = newAz > 180 ? newAz - 360 : newAz;

        setAzimuth(Math.round(normalizedAz));
        setDistance(Math.round(newDist * 100) / 100);
        onChange?.(normalizedAz, newDist);
    };

    const handleKeyDown = (event: ReactKeyboardEvent<HTMLCanvasElement>): void => {
        const isArrowKey = event.key.startsWith('Arrow');
        if (!isArrowKey) {
            return;
        }
        const direction = event.key === 'ArrowUp' || event.key === 'ArrowRight' ? 1 : -1;
        // The slider exposes azimuth as aria-valuenow; consume the arrow keys so
        // the canvas role="slider" stays keyboard-operable per the ARIA contract.
        event.preventDefault();
        const nextAzimuth = Math.min(180, Math.max(-180, azimuth + direction * AZIMUTH_KEYBOARD_STEP_DEGREES));
        if (nextAzimuth === azimuth) {
            return;
        }
        setAzimuth(nextAzimuth);
        onChange?.(nextAzimuth, distance);
    };

    return (
        <ScreenFrame>
            <canvas
                ref={canvasRef}
                width={size}
                height={size}
                style={{ width: `${size}px`, height: `${size}px` }}
                className="block cursor-crosshair focus-visible:outline-2 focus-visible:-outline-offset-3 focus-visible:outline-ring"
                aria-label={`Spatial panner: ${azimuth}° azimuth, ${(distance * 100).toFixed(0)}% distance`}
                role="slider"
                aria-valuenow={azimuth}
                aria-valuemin={-180}
                aria-valuemax={180}
                tabIndex={0}
                onKeyDown={handleKeyDown}
                onMouseDown={(event) => {
                    dragging.current = true;
                    handlePointer(event);
                }}
                onMouseMove={(event) => {
                    if (dragging.current) {
                        handlePointer(event);
                    }
                }}
                onMouseUp={() => {
                    dragging.current = false;
                }}
                onMouseLeave={() => {
                    dragging.current = false;
                }}
            />
        </ScreenFrame>
    );
};
