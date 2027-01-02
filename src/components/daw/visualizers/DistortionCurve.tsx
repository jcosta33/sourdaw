/**
 * DistortionCurve — Canvas2D waveshaper transfer function visualization.
 *
 * Draws the input->output transfer curve for a waveshaper distortion,
 * showing how the drive parameter clips the signal. Higher drive = more
 * aggressive S-curve. Uses 45 degree unity line as reference.
 */
import { type ReactElement, useRef, useEffect, useLayoutEffect } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { useFontRevision } from '#/components/useFontRevision';
import { resolveToken } from '#/utils/UI/resolveToken';

import { visualizerFont, visualizerLabelColor } from './visualizerText';

type DistortionCurveProps = {
    drive: number; // 0–100
    tone: number; // 200–8000 Hz (for display label only)
    mix: number; // 0–1
    width?: number;
    height?: number;
    onParamChange?: (paramId: string, value: number) => void;
    onGestureStart?: () => number;
    isGestureCurrent?: (token: number) => boolean;
    onGestureCommit?: () => void;
    onGestureCancel?: () => void;
};

type CurveGesture = {
    pointerId: number;
    canvas: HTMLCanvasElement;
    token: number;
    lastY: number;
    drive: number;
    change: NonNullable<DistortionCurveProps['onParamChange']>;
    isCurrent: DistortionCurveProps['isGestureCurrent'];
    commit: DistortionCurveProps['onGestureCommit'];
    cancel: DistortionCurveProps['onGestureCancel'];
};

function finishGesture(gestureRef: { current: CurveGesture | null }, commit: boolean): void {
    const gesture = gestureRef.current;
    if (!gesture) {
        return;
    }
    // Releasing capture can synchronously report lost capture; retire the session first.
    gestureRef.current = null;
    const { canvas, pointerId } = gesture;
    try {
        if (!canvas.hasPointerCapture || canvas.hasPointerCapture(pointerId)) {
            canvas.releasePointerCapture(pointerId);
        }
    } finally {
        canvas.style.cursor = 'grab';
        if (commit) {
            gesture.commit?.();
        } else {
            gesture.cancel?.();
        }
    }
}

/** Attempt to match the waveshaper curve used in deviceNodeFactory */
const waveshape = (xPos: number, drive: number): number => {
    const kIndex = drive * 4; // amplify the effect
    if (kIndex === 0) {
        return xPos;
    }
    return Math.tanh(xPos * kIndex) / Math.tanh(kIndex);
};

export const DistortionCurve = ({
    drive,
    tone: _tone,
    mix,
    width = 200,
    height = 120,
    onParamChange,
    onGestureStart,
    isGestureCurrent,
    onGestureCommit,
    onGestureCancel,
}: ClosedProps<DistortionCurveProps>): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const gestureRef = useRef<CurveGesture | null>(null);
    const isInteractive = !!onParamChange;
    const fontRevision = useFontRevision();

    useLayoutEffect(() => {
        const gesture = gestureRef.current;
        if (gesture && (!isInteractive || (gesture.isCurrent && !gesture.isCurrent(gesture.token)))) {
            finishGesture(gestureRef, false);
        }
    });

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return;
        }

        const dpr = window.devicePixelRatio || 1;
        canvas.width = width * dpr;
        canvas.height = height * dpr;
        ctx.scale(dpr, dpr);

        ctx.clearRect(0, 0, width, height);

        // Background — deep gradient
        const bgGrad = ctx.createLinearGradient(0, 0, 0, height);
        bgGrad.addColorStop(0, '#0e0e12');
        bgGrad.addColorStop(1, '#060608');
        ctx.fillStyle = bgGrad;
        ctx.beginPath();
        ctx.roundRect(0, 0, width, height, 4);
        ctx.fill();

        const pad = 8;
        const gw = width - pad * 2;
        const gh = height - pad * 2;

        // Grid: unity line (45°)
        ctx.strokeStyle = 'rgba(255,255,255,0.06)';
        ctx.lineWidth = 0.5;
        ctx.setLineDash([2, 3]);
        ctx.beginPath();
        ctx.moveTo(pad, pad + gh);
        ctx.lineTo(pad + gw, pad);
        ctx.stroke();
        ctx.setLineDash([]);

        // Grid: center cross — subtle dotted
        ctx.strokeStyle = 'rgba(255,255,255,0.04)';
        ctx.setLineDash([1, 4]);
        ctx.beginPath();
        ctx.moveTo(pad + gw / 2, pad);
        ctx.lineTo(pad + gw / 2, pad + gh);
        ctx.moveTo(pad, pad + gh / 2);
        ctx.lineTo(pad + gw, pad + gh / 2);
        ctx.stroke();
        ctx.setLineDash([]);

        // Compute transfer curve
        const accPeach = resolveToken('--color-accent-peach', '#f0944c', canvas);
        const normalizedDrive = drive / 100; // 0–1
        const points: [number, number][] = [];
        const steps = gw;

        for (let index = 0; index <= steps; index++) {
            const inputNorm = index / steps; // 0–1
            const input = inputNorm * 2 - 1; // -1 to +1
            const shaped = waveshape(input, normalizedDrive);
            // Blend with dry based on mix
            const blended = input * (1 - mix) + shaped * mix;
            const outputNorm = (blended + 1) / 2; // back to 0–1
            const xPos = pad + index;
            const yPos = pad + gh - outputNorm * gh;
            points.push([xPos, yPos]);
        }

        // Fill under curve — gradient
        ctx.beginPath();
        ctx.moveTo(pad, pad + gh);
        for (const [xPos, yPos] of points) {
            ctx.lineTo(xPos, yPos);
        }
        ctx.lineTo(pad + gw, pad + gh);
        ctx.closePath();
        const distFillGrad = ctx.createLinearGradient(0, pad, 0, pad + gh);
        distFillGrad.addColorStop(0, `${accPeach}22`);
        distFillGrad.addColorStop(1, `${accPeach}04`);
        ctx.fillStyle = distFillGrad;
        ctx.fill();

        // Glow pass
        ctx.beginPath();
        for (let index = 0; index < points.length; index++) {
            const [xPos, yPos] = points[index]!;
            if (index === 0) {
                ctx.moveTo(xPos, yPos);
            } else {
                ctx.lineTo(xPos, yPos);
            }
        }
        ctx.strokeStyle = `${accPeach}28`;
        ctx.lineWidth = 5;
        ctx.stroke();

        // Sharp stroke
        ctx.beginPath();
        for (let index = 0; index < points.length; index++) {
            const [xPos, yPos] = points[index]!;
            if (index === 0) {
                ctx.moveTo(xPos, yPos);
            } else {
                ctx.lineTo(xPos, yPos);
            }
        }
        ctx.strokeStyle = accPeach;
        ctx.lineWidth = 1.5;
        ctx.stroke();

        // Labels
        ctx.fillStyle = visualizerLabelColor(canvas);
        ctx.font = visualizerFont('sans');
        // The curve runs bottom left to top right, so the labels take the other two corners.
        ctx.textAlign = 'right';
        ctx.fillText('In', pad + gw, height - 1);
        ctx.textAlign = 'left';
        ctx.fillText('Out', pad, pad + 1);

        // "Drag to adjust" hint
        if (isInteractive && !gestureRef.current) {
            ctx.font = visualizerFont('sans');
            ctx.textAlign = 'center';
            ctx.fillText('Drag to adjust', width / 2, pad + 10);
        }
    }, [drive, mix, width, height, _tone, isInteractive, fontRevision]);

    useLayoutEffect(() => {
        const cancel = (): void => finishGesture(gestureRef, false);
        const visibilityChanged = (): void => {
            if (document.visibilityState === 'hidden') {
                cancel();
            }
        };
        window.addEventListener('blur', cancel);
        document.addEventListener('visibilitychange', visibilityChanged);
        return () => {
            window.removeEventListener('blur', cancel);
            document.removeEventListener('visibilitychange', visibilityChanged);
            cancel();
        };
    }, []);

    const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
        if (!onParamChange || gestureRef.current || event.button !== 0 || !Number.isFinite(event.clientY)) {
            return;
        }
        const canvas = canvasRef.current;
        if (!canvas) {
            return;
        }
        const token = onGestureStart?.() ?? 0;
        if (token < 0 || (isGestureCurrent && !isGestureCurrent(token))) {
            return;
        }
        const gesture: CurveGesture = {
            pointerId: event.pointerId,
            canvas,
            token,
            lastY: event.clientY,
            drive,
            change: onParamChange,
            isCurrent: isGestureCurrent,
            commit: onGestureCommit,
            cancel: onGestureCancel,
        };
        gestureRef.current = gesture;
        try {
            canvas.setPointerCapture(event.pointerId);
        } catch (error) {
            if (gestureRef.current === gesture) {
                gestureRef.current = null;
                canvas.style.cursor = 'grab';
                gesture.cancel?.();
            }
            if (error instanceof DOMException && ['NotFoundError', 'InvalidStateError'].includes(error.name)) {
                return;
            }
            throw error;
        }
        if (gestureRef.current === gesture) {
            canvas.style.cursor = 'grabbing';
        }
    };

    const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
        const gesture = gestureRef.current;
        if (!gesture || gesture.pointerId !== event.pointerId) {
            return;
        }
        if (!Number.isFinite(event.clientY) || (gesture.isCurrent && !gesture.isCurrent(gesture.token))) {
            finishGesture(gestureRef, false);
            return;
        }
        const deltaY = gesture.lastY - event.clientY; // up = positive
        gesture.lastY = event.clientY;
        // Map vertical drag to drive change: ~0.5 drive units per pixel
        const sensitivity = 0.5;
        const newDrive = Math.max(0, Math.min(100, gesture.drive + deltaY * sensitivity));
        gesture.drive = newDrive;
        gesture.change('dist-drive', newDrive);
    };

    const handlePointerUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
        if (gestureRef.current?.pointerId === event.pointerId) {
            finishGesture(gestureRef, true);
        }
    };

    const handlePointerCancel = (event: React.PointerEvent<HTMLCanvasElement>): void => {
        if (gestureRef.current?.pointerId === event.pointerId) {
            finishGesture(gestureRef, false);
        }
    };

    return (
        <canvas
            ref={canvasRef}
            style={{ width, height, cursor: isInteractive ? 'grab' : undefined }}
            className="rounded border border-border/30"
            aria-label="Distortion transfer curve"
            data-surface-theme="dark"
            role="img"
            onPointerDown={isInteractive ? handlePointerDown : undefined}
            onPointerMove={isInteractive ? handlePointerMove : undefined}
            onPointerUp={isInteractive ? handlePointerUp : undefined}
            onPointerCancel={isInteractive ? handlePointerCancel : undefined}
            onLostPointerCapture={isInteractive ? handlePointerCancel : undefined}
        />
    );
};
