import { type PointerEvent, type ReactElement, useRef } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { type CrustScreenSize, useCrustScreenSize } from '../hooks/useCrustScreenSize';

type ScreenPoint = { x: number; y: number };

type CrustScreenProps = {
    label: string;
    /** A screen read as one picture is an image; one with a handle or with figures to read is a group. */
    role: 'img' | 'group';
    /** The size the picture is laid out for. */
    fallback: CrustScreenSize;
    className?: string;
    /** Takes where a pointer stands while it drags across the picture. */
    onDrag?: (point: ScreenPoint, size: CrustScreenSize) => void;
    children: (size: CrustScreenSize) => ReactElement;
};

/** A recessed screen with one picture on it, drawn in the screen's own pixels. */
export const CrustScreen = ({ label, role, fallback, className, onDrag, children }: CrustScreenProps): ReactElement => {
    const ref = useRef<HTMLDivElement>(null);
    const size = useCrustScreenSize(ref, fallback);

    const dragTo = (event: PointerEvent<SVGSVGElement>): void => {
        const box = event.currentTarget.getBoundingClientRect();
        onDrag?.({ x: event.clientX - box.left, y: event.clientY - box.top }, size);
    };

    return (
        <div
            ref={ref}
            className={cn(
                'daw-screen relative overflow-hidden rounded-sm font-display text-[11px] font-medium tabular-nums',
                FORCED_EDGE_CLASS_NAME,
                className
            )}
        >
            <svg
                viewBox={`0 0 ${size.width} ${size.height}`}
                role={role}
                aria-label={label}
                className={cn(
                    'absolute inset-0 block size-full fill-screen-label select-none forced-colors:fill-[CanvasText]',
                    onDrag === undefined ? null : 'cursor-grab touch-none'
                )}
                onPointerDown={(event) => {
                    if (onDrag === undefined || event.button !== 0) {
                        return;
                    }
                    // The arrow keys carry on where the drag leaves off.
                    event.preventDefault();
                    event.currentTarget.querySelector<SVGElement>('[role="slider"]')?.focus({ preventScroll: true });
                    event.currentTarget.setPointerCapture(event.pointerId);
                    dragTo(event);
                }}
                onPointerMove={(event) => {
                    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                        dragTo(event);
                    }
                }}
            >
                {children(size)}
            </svg>
        </div>
    );
};
