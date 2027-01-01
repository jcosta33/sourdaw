import { type ReactElement, useEffect, useRef } from 'react';

import { createHistoryState, type HistoryState, recordHistory } from './historyGraphModel';
import { paintHistorySnapshot } from './historyGraphPainter';

export const HistoryGraph = ({ cents, active }: { cents: number; active: boolean }): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const historyStateRef = useRef<HistoryState>(createHistoryState());
    const centsRef = useRef(cents);
    const activeRef = useRef(active);
    const rafRef = useRef(0);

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

        let logicalWidth = 720;
        const logicalHeight = 112;
        const resize = (): void => {
            logicalWidth = canvas.clientWidth || 720;
            const dpr = window.devicePixelRatio || 1;
            canvas.width = Math.round(logicalWidth * dpr);
            canvas.height = Math.round(logicalHeight * dpr);
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        };
        resize();
        const observer = new ResizeObserver(resize);
        observer.observe(canvas);

        const draw = (timestamp: number): void => {
            const state = historyStateRef.current;
            recordHistory(state, timestamp, centsRef.current, activeRef.current);
            paintHistorySnapshot(ctx, state, { width: logicalWidth, height: logicalHeight });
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
            className="mx-auto block h-[112px] w-full max-w-[720px]"
            role="img"
            aria-label="Pitch history graph"
        />
    );
};
