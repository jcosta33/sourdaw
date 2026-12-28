import { type ReactElement, useEffect, useRef } from 'react';

import { paintNeedleFrame } from './needlePainter';

export const NeedleDisplay = ({
    cents,
    active,
    confidence,
}: {
    cents: number;
    active: boolean;
    confidence: number;
}): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const centsRef = useRef(cents);
    const activeRef = useRef(active);
    const confidenceRef = useRef(confidence);
    const rafRef = useRef(0);

    useEffect(() => {
        centsRef.current = cents;
        activeRef.current = active;
        confidenceRef.current = confidence;
    }, [cents, active, confidence]);

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return undefined;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return undefined;
        }

        let logicalWidth = 480;
        let logicalHeight = 200;
        const resize = (): void => {
            logicalWidth = canvas.clientWidth || 480;
            logicalHeight = (logicalWidth * 200) / 480;
            const dpr = window.devicePixelRatio || 1;
            canvas.width = Math.round(logicalWidth * dpr);
            canvas.height = Math.round(logicalHeight * dpr);
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        };
        resize();
        const observer = new ResizeObserver(resize);
        observer.observe(canvas);

        const draw = (): void => {
            paintNeedleFrame(ctx, {
                width: logicalWidth,
                height: logicalHeight,
                cents: centsRef.current,
                active: activeRef.current,
                confidence: confidenceRef.current,
            });
            rafRef.current = requestAnimationFrame(draw);
        };

        rafRef.current = requestAnimationFrame(draw);
        return () => {
            observer.disconnect();
            cancelAnimationFrame(rafRef.current);
        };
    }, []);

    return (
        <canvas
            ref={canvasRef}
            className="mx-auto block aspect-[12/5] h-auto w-full max-w-[480px]"
            role="img"
            aria-label="Needle tuner display"
            data-testid="tuner-needle-display"
        />
    );
};
