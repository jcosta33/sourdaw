import { type PointerEvent, type ReactElement, useRef } from 'react';

import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { cn } from '#/utils/Styles/cn';

export const MIN_MULT = 0.25;
export const MAX_MULT = 4.0;

const PIXELS_PER_DOUBLING = 55;

type Drag = {
    pointerId: number;
    startY: number;
    startValue: number;
    lastValue: number;
    write: (value: number) => void;
};

type DecayEqPointProps = {
    label: string;
    value: number;
    x: number;
    y: number;
    /** Why the engine ignores this band just now, or null while it can be set. */
    reason: string | null;
    onChange: (value: number) => void;
    /** Returns the writer for one drag, so that the whole drag can be undone at once. */
    onDragStart: () => (value: number) => void;
};

const draggedValue = (drag: Drag, clientY: number): number => {
    const value = drag.startValue * 2 ** ((drag.startY - clientY) / PIXELS_PER_DOUBLING);
    return Math.round(Math.min(MAX_MULT, Math.max(MIN_MULT, value)) * 100) / 100;
};

/** The pointer handlers of a vertical drag, which doubles the multiplier for every fixed distance upward. */
function useDecayEqDrag({ value, reason, onDragStart }: Pick<DecayEqPointProps, 'value' | 'reason' | 'onDragStart'>) {
    const dragRef = useRef<Drag | null>(null);

    const startDrag = (event: PointerEvent<HTMLDivElement>): void => {
        if (reason !== null || event.button !== 0) {
            return;
        }
        event.preventDefault();
        event.currentTarget.querySelector('input')?.focus();
        event.currentTarget.setPointerCapture(event.pointerId);
        dragRef.current = {
            pointerId: event.pointerId,
            startY: event.clientY,
            startValue: value,
            lastValue: value,
            write: onDragStart(),
        };
    };
    const drag = (event: PointerEvent<HTMLDivElement>): void => {
        const current = dragRef.current;
        if (!current || current.pointerId !== event.pointerId || reason !== null) {
            return;
        }
        const next = draggedValue(current, event.clientY);
        if (next !== current.lastValue) {
            current.lastValue = next;
            current.write(next);
        }
    };
    const endDrag = (): void => {
        dragRef.current = null;
    };

    return {
        onPointerDown: startDrag,
        onPointerMove: drag,
        onPointerUp: endDrag,
        onPointerCancel: endDrag,
        onLostPointerCapture: endDrag,
    };
}

/** One Decay EQ band on the curve: a slider that a pointer drags up and down. */
export const DecayEqPoint = ({
    label,
    value,
    x,
    y,
    reason,
    onChange,
    onDragStart,
}: DecayEqPointProps): ReactElement => {
    const dragHandlers = useDecayEqDrag({ value, reason, onDragStart });

    return (
        <div className="absolute -translate-x-1/2 -translate-y-1/2" style={{ left: x, top: y }}>
            <DeviceControlReason reason={reason}>
                {(reasonId) => (
                    <div
                        className={cn(
                            'grid size-6 touch-none place-items-center rounded-full',
                            'has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring',
                            reason === null && 'cursor-ns-resize'
                        )}
                        {...dragHandlers}
                    >
                        <input
                            type="range"
                            aria-label={`Decay EQ ${label}`}
                            aria-valuetext={`${value.toFixed(2)}×`}
                            aria-describedby={reasonId}
                            aria-disabled={reason === null ? undefined : true}
                            min={MIN_MULT}
                            max={MAX_MULT}
                            step={0.01}
                            value={value}
                            className="sr-only"
                            onChange={(event) => {
                                if (reason === null) {
                                    onChange(event.currentTarget.valueAsNumber);
                                }
                            }}
                        />
                        <span
                            aria-hidden="true"
                            className={cn(
                                'size-[11px] rounded-full border-2 border-card-floor forced-colors:bg-[CanvasText]',
                                reason === null ? 'bg-text-primary' : 'bg-text-tertiary'
                            )}
                        />
                    </div>
                )}
            </DeviceControlReason>
        </div>
    );
};
