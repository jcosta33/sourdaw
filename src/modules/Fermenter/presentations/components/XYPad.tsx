import { type ReactElement, useEffect, useRef } from 'react';

type XYPadProps = {
    xValue: number;
    yValue: number;
    xLabel?: string;
    yLabel?: string;
    /** Starts a drag; `false` refuses it. */
    onGestureStart: () => boolean;
    /** Previews one pointer sample; `false` ends the drag. */
    onPointerChange: (x: number, y: number) => boolean;
    /** Settles a released drag and reports its own failure. */
    onGestureEnd: () => Promise<void>;
    onGestureCancel: () => void;
    size?: number;
};

function pointerPair(event: React.PointerEvent<HTMLCanvasElement>): { x: number; y: number } | null {
    const rect = event.currentTarget.getBoundingClientRect();
    const coordinates = [event.clientX, event.clientY, rect.width, rect.height, rect.left, rect.top];
    if (!coordinates.every(Number.isFinite) || rect.width <= 0 || rect.height <= 0) {
        return null;
    }
    return {
        x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
        y: Math.max(0, Math.min(1, 1 - (event.clientY - rect.top) / rect.height)),
    };
}

export const XYPad = ({
    xValue,
    yValue,
    xLabel = 'X',
    yLabel = 'Y',
    onGestureStart,
    onPointerChange,
    onGestureEnd,
    onGestureCancel,
    size = 120,
}: XYPadProps): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const draggingRef = useRef<number | null>(null);
    const settlingRef = useRef(false);
    const lastPairRef = useRef<{ x: number; y: number } | null>(null);
    const cancelRef = useRef(onGestureCancel);

    useEffect(() => {
        cancelRef.current = onGestureCancel;
    }, [onGestureCancel]);

    useEffect(
        () => () => {
            if (draggingRef.current !== null) {
                draggingRef.current = null;
                cancelRef.current();
            }
        },
        []
    );

    function cancelGesture(): void {
        draggingRef.current = null;
        onGestureCancel();
    }

    function updateFromPointer(event: React.PointerEvent<HTMLCanvasElement>): void {
        const pair = pointerPair(event);
        if (!pair) {
            return;
        }
        if (lastPairRef.current?.x === pair.x && lastPairRef.current.y === pair.y) {
            return;
        }
        if (!onPointerChange(pair.x, pair.y)) {
            cancelGesture();
            return;
        }
        lastPairRef.current = pair;
    }

    function startGesture(event: React.PointerEvent<HTMLCanvasElement>): void {
        if (event.button !== 0 || draggingRef.current !== null || settlingRef.current || !onGestureStart()) {
            return;
        }
        lastPairRef.current = null;
        draggingRef.current = event.pointerId;
        event.currentTarget.setPointerCapture(event.pointerId);
        updateFromPointer(event);
    }

    function trackGesture(event: React.PointerEvent<HTMLCanvasElement>): void {
        if (draggingRef.current === event.pointerId) {
            updateFromPointer(event);
        }
    }

    function releaseSettling(): void {
        settlingRef.current = false;
    }

    function finishGesture(event: React.PointerEvent<HTMLCanvasElement>): void {
        if (draggingRef.current !== event.pointerId) {
            return;
        }
        updateFromPointer(event);
        if (draggingRef.current === null) {
            return;
        }
        draggingRef.current = null;
        settlingRef.current = true;
        // The owner of the commit reports a failure; the pad only has to accept the next drag.
        void onGestureEnd().then(releaseSettling, releaseSettling);
    }

    function abortGesture(event: React.PointerEvent<HTMLCanvasElement>): void {
        if (draggingRef.current === event.pointerId) {
            cancelGesture();
        }
    }

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return;
        }

        const context = canvas.getContext('2d');
        if (!context) {
            return;
        }

        const dpr = window.devicePixelRatio || 1;
        canvas.width = size * dpr;
        canvas.height = size * dpr;

        context.setTransform(1, 0, 0, 1, 0, 0);
        context.scale(dpr, dpr);
        context.clearRect(0, 0, size, size);

        context.fillStyle = '#101218';
        context.fillRect(0, 0, size, size);

        const background = context.createLinearGradient(0, 0, size, size);
        background.addColorStop(0, 'rgba(127,184,196,0.22)');
        background.addColorStop(0.5, 'rgba(16,18,24,0.0)');
        background.addColorStop(1, 'rgba(196,170,95,0.22)');
        context.fillStyle = background;
        context.fillRect(0, 0, size, size);

        context.strokeStyle = 'rgba(255,255,255,0.08)';
        context.lineWidth = 1;
        for (let index = 1; index < 4; index += 1) {
            const offset = (index / 4) * size;
            context.beginPath();
            context.moveTo(offset, 0);
            context.lineTo(offset, size);
            context.moveTo(0, offset);
            context.lineTo(size, offset);
            context.stroke();
        }

        const puckX = xValue * size;
        const puckY = (1 - yValue) * size;

        context.strokeStyle = 'rgba(127,184,196,0.32)';
        context.beginPath();
        context.moveTo(puckX, 0);
        context.lineTo(puckX, size);
        context.moveTo(0, puckY);
        context.lineTo(size, puckY);
        context.stroke();

        const glow = context.createRadialGradient(puckX, puckY, 0, puckX, puckY, 18);
        glow.addColorStop(0, 'rgba(127,184,196,0.35)');
        glow.addColorStop(1, 'rgba(127,184,196,0)');
        context.fillStyle = glow;
        context.fillRect(puckX - 18, puckY - 18, 36, 36);

        context.fillStyle = '#7fb8c4';
        context.beginPath();
        context.arc(puckX, puckY, 4.5, 0, Math.PI * 2);
        context.fill();

        context.font = '500 10px system-ui';
        context.textAlign = 'center';

        const xPillWidth = context.measureText(xLabel).width + 8;
        context.fillStyle = 'rgba(10, 12, 16, 0.82)';
        context.fillRect(size / 2 - xPillWidth / 2, size - 16, xPillWidth, 13);
        context.fillStyle = '#f1f5f9';
        context.fillText(xLabel, size / 2, size - 6);

        context.save();
        context.translate(11, size / 2);
        context.rotate(-Math.PI / 2);
        const yPillWidth = context.measureText(yLabel).width + 8;
        context.fillStyle = 'rgba(10, 12, 16, 0.82)';
        context.fillRect(-yPillWidth / 2, -10, yPillWidth, 13);
        context.fillStyle = '#f1f5f9';
        context.fillText(yLabel, 0, 0);
        context.restore();
    }, [size, xLabel, xValue, yLabel, yValue]);

    return (
        <div className="flex flex-col items-center gap-1.5">
            <canvas
                ref={canvasRef}
                className="rounded-[16px] border border-border/40"
                style={{
                    width: size,
                    height: size,
                    cursor: 'grab',
                    touchAction: 'none',
                }}
                onPointerDown={startGesture}
                onPointerMove={trackGesture}
                onPointerUp={finishGesture}
                onPointerCancel={abortGesture}
                onLostPointerCapture={abortGesture}
            />
            <div
                className="flex w-full items-center justify-between px-1 text-[10px] tabular-nums text-muted-foreground"
                aria-live="polite"
            >
                <span>
                    {xLabel} <span className="font-medium text-foreground">{Math.round(xValue * 100)}%</span>
                </span>
                <span>
                    {yLabel} <span className="font-medium text-foreground">{Math.round(yValue * 100)}%</span>
                </span>
            </div>
        </div>
    );
};
