import { type KeyboardEvent, type PointerEvent, type ReactElement, useRef, useState } from 'react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

type PercentBoxProps = {
    /** The box's accessible name. */
    label: string;
    /** 0 to 1. */
    value: number;
    disabled: boolean;
    description?: string;
    /** An arrow key or a drag reached a new value. */
    onStep: (value: number) => void;
    /** The key or pointer that stepped was let go. */
    onRelease: () => void;
    /** A typed value was entered. */
    onType: (value: number) => void;
    onCancel: () => void;
};

type Drag = { pointerId: number; startY: number; startPercent: number; moved: boolean };

/** Vertical pixels before a press on the box becomes a drag rather than a click to type. */
const DRAG_SLOP_PX = 3;
const PERCENT_PER_PIXEL = 0.5;

const KEY_STEPS: Record<string, number> = { ArrowUp: 1, ArrowDown: -1, PageUp: 10, PageDown: -10 };
const KEY_ENDS: Record<string, number> = { Home: 0, End: 100 };

const clampPercent = (percent: number): number => Math.max(0, Math.min(100, Math.round(percent)));

function steppedPercent(key: string, percent: number): number | null {
    const end = KEY_ENDS[key];
    if (end !== undefined) {
        return end;
    }
    const step = KEY_STEPS[key];
    return step === undefined ? null : clampPercent(percent + step);
}

function typedPercent(text: string): number | null {
    const digits = text.replace('%', '').trim();
    const parsed = Number(digits);
    return digits === '' || !Number.isFinite(parsed) ? null : clampPercent(parsed);
}

function usePercentDrag(percent: number, { onStep, onRelease, onCancel }: PercentBoxProps) {
    const dragRef = useRef<Drag | null>(null);

    function start(event: PointerEvent<HTMLInputElement>): void {
        if (event.button === 0) {
            dragRef.current = {
                pointerId: event.pointerId,
                startY: event.clientY,
                startPercent: percent,
                moved: false,
            };
        }
    }

    function move(event: PointerEvent<HTMLInputElement>): boolean {
        const drag = dragRef.current;
        if (drag?.pointerId !== event.pointerId) {
            return false;
        }
        const travel = drag.startY - event.clientY;
        if (!drag.moved && Math.abs(travel) < DRAG_SLOP_PX) {
            return false;
        }
        if (!drag.moved) {
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.moved = true;
        }
        onStep(clampPercent(drag.startPercent + travel * PERCENT_PER_PIXEL) / 100);
        return true;
    }

    function end(event: PointerEvent<HTMLInputElement>, finish: () => void): void {
        const drag = dragRef.current;
        if (drag?.pointerId !== event.pointerId) {
            return;
        }
        dragRef.current = null;
        if (drag.moved) {
            finish();
        }
    }

    return {
        isRunning: () => dragRef.current?.moved === true,
        start,
        move,
        release: (event: PointerEvent<HTMLInputElement>) => end(event, onRelease),
        cancel: (event: PointerEvent<HTMLInputElement>) => end(event, onCancel),
        drop: () => {
            dragRef.current = null;
        },
    };
}

/** A percentage in a small box: typed, stepped with the arrow keys or dragged up and down. */
export const PercentBox = (props: PercentBoxProps): ReactElement => {
    const { label, value, disabled, description, onStep, onRelease, onType, onCancel } = props;
    const [draft, setDraft] = useState<string | null>(null);
    const percent = clampPercent(value * 100);
    const drag = usePercentDrag(percent, props);

    function enterDraft(): void {
        const typed = draft === null ? null : typedPercent(draft);
        setDraft(null);
        if (typed !== null) {
            onType(typed / 100);
        }
    }

    function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
        if (event.key === 'Enter') {
            enterDraft();
            return;
        }
        if (event.key === 'Escape') {
            // With nothing typed or dragged the press is not the box's, and the panel may use it.
            if (draft !== null || drag.isRunning()) {
                event.preventDefault();
            }
            drag.drop();
            setDraft(null);
            onCancel();
            return;
        }
        const next = steppedPercent(event.key, percent);
        if (next !== null) {
            event.preventDefault();
            setDraft(null);
            onStep(next / 100);
        }
    }

    return (
        <DawCompactInput
            type="text"
            role="spinbutton"
            inputMode="numeric"
            align="center"
            monospace
            className={cn('w-[38px] shrink-0 cursor-ns-resize touch-none px-0 select-none', FORCED_EDGE_CLASS_NAME)}
            aria-label={label}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            aria-valuetext={`${percent}%`}
            title={description}
            disabled={disabled}
            value={draft ?? `${percent}%`}
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={handleKeyDown}
            onKeyUp={(event) => {
                if (steppedPercent(event.key, percent) !== null) {
                    onRelease();
                }
            }}
            onBlur={() => {
                if (draft === null) {
                    onRelease();
                    return;
                }
                enterDraft();
            }}
            onPointerDown={drag.start}
            onPointerMove={(event) => {
                if (drag.move(event)) {
                    setDraft(null);
                }
            }}
            onPointerUp={drag.release}
            onPointerCancel={drag.cancel}
        />
    );
};
