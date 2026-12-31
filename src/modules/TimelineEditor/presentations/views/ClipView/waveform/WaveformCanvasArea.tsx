import { type MouseEvent, type ReactElement, type ReactNode, type RefObject } from 'react';

import { Row } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

import { type useWaveformMarkerDrag } from './useWaveformMarkerDrag';
import { type WaveformViewportSize } from './useWaveformViewport';

type WaveformCanvasAreaProps = {
    scrollerRef: RefObject<HTMLDivElement | null>;
    onScroll: () => void;
    spacerWidth: number;
    isDraggingFile: boolean;
    hasAudio: boolean;
    canvasRef: RefObject<HTMLCanvasElement | null>;
    markerDrag: ReturnType<typeof useWaveformMarkerDrag>;
    onContextMenu: (event: MouseEvent<HTMLElement>) => void;
    size: WaveformViewportSize;
    /** The layer over the canvas, whose left edge the paint keeps at beat 0. */
    layerRef: RefObject<HTMLDivElement | null>;
    children: ReactNode;
};

export const WaveformCanvasArea = ({
    scrollerRef,
    onScroll,
    spacerWidth,
    isDraggingFile,
    hasAudio,
    canvasRef,
    markerDrag,
    onContextMenu,
    size,
    layerRef,
    children,
}: WaveformCanvasAreaProps): ReactElement => (
    <div className="relative min-w-0 flex-1">
        <div ref={scrollerRef} className="absolute inset-0 overflow-x-auto overflow-y-hidden" onScroll={onScroll}>
            <div className="h-full min-w-full" style={{ width: spacerWidth }}>
                <canvas
                    aria-label="Waveform editor"
                    ref={canvasRef}
                    className={cn(
                        'sticky left-0 block',
                        markerDrag.isDraggingMarker ? 'cursor-ew-resize' : 'cursor-crosshair'
                    )}
                    onPointerDown={markerDrag.handlePointerDown}
                    onPointerMove={markerDrag.handlePointerMove}
                    onPointerUp={markerDrag.finishMarkerDrag}
                    onPointerCancel={markerDrag.cancelMarkerDrag}
                    onLostPointerCapture={markerDrag.finishMarkerDrag}
                    onDoubleClick={markerDrag.handleDoubleClick}
                    onContextMenu={onContextMenu}
                />
                {/* Inside the scroller, so the wheel over a grip still scrolls; clipped, so focus cannot. */}
                <div
                    className="pointer-events-none sticky left-0 overflow-clip"
                    style={{ width: size.width, height: size.height, marginTop: -size.height }}
                >
                    <div ref={layerRef} className="absolute left-0 top-0">
                        {children}
                    </div>
                </div>
            </div>
        </div>
        {isDraggingFile || !hasAudio ? (
            <Row justify="center" className="pointer-events-none absolute inset-0 z-10">
                <span className={cn('text-xs text-foreground', hasAudio && 'rounded-sm bg-surface-overlay px-2 py-1')}>
                    Drop an audio file here
                </span>
            </Row>
        ) : null}
    </div>
);
