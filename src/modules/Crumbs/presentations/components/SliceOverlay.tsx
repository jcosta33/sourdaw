/**
 * Slice marker overlay rendered on top of the waveform.
 * Markers are draggable for repositioning.
 */

import { type ReactElement, useRef } from 'react';

import { cn } from '#/utils/Styles/cn';

import type { SliceMarker } from '../../models/CrumbsTypes';

type SliceOverlayProps = {
    markers: SliceMarker[];
    totalFrames: number;
    activeSliceIndex: number;
    height: number;
    onMarkerDrag: (id: string, framePosition: number) => void;
    onSelectSlice: (index: number) => void;
};

/** One frame-position nudge per arrow-key press for keyboard marker adjustment. */
const KEYBOARD_NUDGE_FRAMES = 1;

/** Past this share of the sample, a marker's name no longer fits on the right of its line. */
const LABEL_ON_LEFT_PAST_PERCENT = 90;

type SliceMarkerHandleProps = {
    marker: SliceMarker;
    totalFrames: number;
    isActive: boolean;
    height: number;
    onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => void;
    onKeyDown: (e: React.KeyboardEvent) => void;
};

const SliceMarkerHandle = ({
    marker,
    totalFrames,
    isActive,
    height,
    onPointerDown,
    onKeyDown,
}: SliceMarkerHandleProps): ReactElement => {
    const positionPercent = (marker.framePosition / totalFrames) * 100;
    // The line stands 4px into the handle, and it and its edge need the screen's last 2px.
    const left = `min(${positionPercent}% - 4px, 100% - 6px)`;
    const isLabelOnLeft = positionPercent > LABEL_ON_LEFT_PAST_PERCENT;
    const labelSideClassName = isLabelOnLeft ? 'right-[calc(50%+3px)]' : 'left-[calc(50%+4px)]';

    return (
        <div
            role="slider"
            tabIndex={0}
            aria-label={`Slice marker ${marker.label}`}
            aria-valuemin={0}
            aria-valuemax={totalFrames}
            aria-valuenow={marker.framePosition}
            className="pointer-events-auto absolute top-0 cursor-col-resize"
            style={{ left, width: 8, height }}
            onPointerDown={onPointerDown}
            onKeyDown={onKeyDown}
        >
            <div
                className={cn(
                    'absolute top-0 left-1/2 border-l ring-1 ring-screen',
                    isActive ? 'border-text-primary' : 'border-screen-label'
                )}
                style={{ height }}
            />
            <div
                className={cn(
                    'absolute -bottom-px text-[11px] leading-[14px]',
                    labelSideClassName,
                    isActive ? 'text-text-primary' : 'text-screen-label'
                )}
            >
                {marker.label}
            </div>
        </div>
    );
};

export const SliceOverlay = ({
    markers,
    totalFrames,
    activeSliceIndex,
    height,
    onMarkerDrag,
    onSelectSlice,
}: SliceOverlayProps): ReactElement => {
    // The overlay sizes itself to its parent (inset-0) so the marker math agrees
    // with the fluid w-full canvas underneath. We measure this element live per
    // drag move so a panel resize / scroll / DPR change mid-drag uses the current
    // frame, not a rect cached at pointerdown.
    const overlayRef = useRef<HTMLDivElement>(null);

    if (totalFrames === 0) {
        return <div />;
    }

    function handlePointerDown(index: number, markerId: string, e: React.PointerEvent<HTMLDivElement>): void {
        const marker = markers[index];
        if (!marker) {
            return;
        }

        e.preventDefault();
        e.stopPropagation();
        onSelectSlice(index);

        const target = e.currentTarget;
        const pointerId = e.pointerId;
        target.setPointerCapture(pointerId);

        const startX = e.clientX;
        const startFrame = marker.framePosition;

        function onMove(moveEvent: PointerEvent): void {
            const overlay = overlayRef.current;
            if (!overlay) {
                return;
            }
            // Re-measure every move so a resize/scroll during the drag scales the
            // delta against the current width rather than a stale one.
            const width = overlay.getBoundingClientRect().width;
            if (width === 0) {
                return;
            }
            const dx = moveEvent.clientX - startX;
            const frameDelta = (dx / width) * totalFrames;
            const newFrame = Math.max(0, Math.min(totalFrames, Math.round(startFrame + frameDelta)));
            onMarkerDrag(markerId, newFrame);
        }

        function onUp(): void {
            target.removeEventListener('pointermove', onMove);
            target.removeEventListener('pointerup', onUp);
            if (target.hasPointerCapture(pointerId)) {
                target.releasePointerCapture(pointerId);
            }
        }

        target.addEventListener('pointermove', onMove);
        target.addEventListener('pointerup', onUp);
    }

    function handleKeyDown(index: number, marker: SliceMarker, e: React.KeyboardEvent): void {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            e.preventDefault();
            onSelectSlice(index);
            const step = e.key === 'ArrowLeft' ? -KEYBOARD_NUDGE_FRAMES : KEYBOARD_NUDGE_FRAMES;
            const newFrame = Math.max(0, Math.min(totalFrames, marker.framePosition + step));
            onMarkerDrag(marker.id, newFrame);
        } else if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onSelectSlice(index);
        }
    }

    return (
        <div ref={overlayRef} className="pointer-events-none absolute inset-0" style={{ height }}>
            {markers.map((marker, index) => (
                <SliceMarkerHandle
                    key={marker.id}
                    marker={marker}
                    totalFrames={totalFrames}
                    isActive={index === activeSliceIndex}
                    height={height}
                    onPointerDown={(e) => handlePointerDown(index, marker.id, e)}
                    onKeyDown={(e) => handleKeyDown(index, marker, e)}
                />
            ))}
        </div>
    );
};
