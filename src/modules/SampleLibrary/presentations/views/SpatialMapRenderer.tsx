import { type ReactElement, useRef, useEffect } from 'react';

import { useThemeRevision } from '#/components/useThemeRevision';
import { useStore } from '#/infra/store/useStore';
import { resolveToken } from '#/utils/UI/resolveToken';

import { type SampleRecord } from '../../models/LibraryTypes';
import { defaultLibraryState, libraryStore } from '../../stores/libraryStore';

type SpatialMapRendererProps = {
    width: number;
    height: number;
    onSampleClick?: (sampleId: string) => void;
};

const HIT_RADIUS = 8;

type Plotted = { id: string; x: number; y: number; favorite: boolean };

/** Project a sample's normalized (-1..1) map coordinate into canvas pixels. */
function project(sample: SampleRecord, width: number, height: number): Plotted | null {
    if (!sample.spatialMap) {
        return null;
    }
    return {
        id: sample.id,
        x: (sample.spatialMap.x + 1) * 0.5 * width,
        y: (sample.spatialMap.y + 1) * 0.5 * height,
        favorite: sample.favorite,
    };
}

/**
 * 2D Spatial Map renderer.
 * R-G3: Browse samples by Timbral Proximity.
 */
export const SpatialMapRenderer = ({ width, height, onSampleClick }: SpatialMapRendererProps): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const libState = useStore(libraryStore, defaultLibraryState);
    const themeRevision = useThemeRevision();

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return;
        }

        ctx.clearRect(0, 0, width, height);
        const accentAmber = resolveToken('--color-accent-amber', '#c4aa5f');
        const textSecondary = resolveToken('--color-text-secondary', '#c4bfb9', canvas);
        const textPrimary = resolveToken('--color-text-primary', '#f0ece7', canvas);

        for (const sample of libState.samples) {
            const p = project(sample, width, height);
            if (!p) {
                continue;
            }
            ctx.fillStyle = p.favorite ? accentAmber : textSecondary;
            ctx.beginPath();
            ctx.arc(p.x, p.y, 3, 0, Math.PI * 2);
            ctx.fill();

            if (p.favorite) {
                ctx.strokeStyle = textPrimary;
                ctx.lineWidth = 1;
                ctx.stroke();
            }
        }
    }, [libState.samples, width, height, themeRevision]);

    const handleClick = (e: React.MouseEvent): void => {
        const canvas = canvasRef.current;
        const rect = canvas?.getBoundingClientRect();
        if (!canvas || !rect) {
            return;
        }
        const mx = (e.clientX - rect.left) * (canvas.width / rect.width);
        const my = (e.clientY - rect.top) * (canvas.height / rect.height);

        // Bucket the plotted points into a uniform grid keyed by hit-radius-sized
        // cells, then probe only the clicked cell and its neighbours instead of
        // distance-testing every sample. Built per click (a rare event) so no
        // render-time memoization is needed.
        const cellSize = HIT_RADIUS;
        const grid = new Map<string, Plotted[]>();
        const cellKey = (cx: number, cy: number): string => `${cx},${cy}`;
        for (const sample of libState.samples) {
            const p = project(sample, width, height);
            if (!p) {
                continue;
            }
            const k = cellKey(Math.floor(p.x / cellSize), Math.floor(p.y / cellSize));
            const bucket = grid.get(k);
            if (bucket) {
                bucket.push(p);
            } else {
                grid.set(k, [p]);
            }
        }

        const cx = Math.floor(mx / cellSize);
        const cy = Math.floor(my / cellSize);
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                const bucket = grid.get(cellKey(cx + dx, cy + dy));
                if (!bucket) {
                    continue;
                }
                for (const p of bucket) {
                    const dist = Math.sqrt((p.x - mx) ** 2 + (p.y - my) ** 2);
                    if (dist < HIT_RADIUS) {
                        onSampleClick?.(p.id);
                        return;
                    }
                }
            }
        }
    };

    return (
        <canvas
            ref={canvasRef}
            width={width}
            height={height}
            onClick={handleClick}
            className="h-auto max-w-full cursor-crosshair bg-surface-base/50 rounded-lg"
        />
    );
};
