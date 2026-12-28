import { type ReactElement, useEffect, useRef } from 'react';

import { paintStrobeFrame } from './strobePainter';

export const StrobeDisplay = ({ cents, active }: { cents: number; active: boolean }): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const phaseRef = useRef(0);
    const rafRef = useRef(0);
    const centsRef = useRef(cents);
    const activeRef = useRef(active);

    useEffect(() => {
        centsRef.current = cents;
        activeRef.current = active;
    }, [cents, active]);

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return undefined;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return undefined;
        }

        // Handle high-DPI displays
        const dpr = window.devicePixelRatio || 1;
        const logicalWidth = 480;
        const logicalHeight = 180;
        canvas.width = logicalWidth * dpr;
        canvas.height = logicalHeight * dpr;
        ctx.scale(dpr, dpr);

        let imageData: ImageData | null = null;
        const draw = (): void => {
            const painted = paintStrobeFrame(
                ctx,
                canvas,
                { phase: phaseRef.current, imageData },
                {
                    width: logicalWidth,
                    height: logicalHeight,
                    cents: centsRef.current,
                    active: activeRef.current,
                }
            );
            phaseRef.current = painted.phase;
            imageData = painted.imageData;
            rafRef.current = requestAnimationFrame(draw);
        };

        rafRef.current = requestAnimationFrame(draw);
        return () => cancelAnimationFrame(rafRef.current);
    }, []);

    return (
        <canvas
            ref={canvasRef}
            className="mx-auto block h-auto w-full max-w-[480px]"
            role="img"
            aria-label="Strobe tuner display"
        />
    );
};
