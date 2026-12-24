import {
    type KeyboardEvent,
    type PointerEvent,
    type ReactElement,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
} from 'react';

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
    /** A new value was typed and entered. */
    onType: (value: number) => void;
    onCancel: () => void;
};

type Drag = { pointerId: number; startY: number; startPercent: number; sentPercent: number; moved: boolean };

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
    // Only a closing percent sign is dropped: "50%30" is no number.
    const digits = text.trim().replace(/%$/, '').replace(',', '.').trim();
    const parsed = Number(digits);
    return digits === '' || !Number.isFinite(parsed) ? null : clampPercent(parsed);
}

function usePercentDrag(percent: number, props: PercentBoxProps, onMoved: () => void) {
    const { disabled, onStep, onRelease, onCancel } = props;
    const dragRef = useRef<Drag | null>(null);

    // A disabled box hears no more of its pointer, so the drag ends here.
    useEffect(() => {
        if (!disabled) {
            return;
        }
        if (dragRef.current?.moved) {
            onCancel();
        }
        dragRef.current = null;
    }, [disabled, onCancel]);

    function start(event: PointerEvent<HTMLInputElement>): void {
        if (event.button !== 0 || dragRef.current !== null) {
            return;
        }
        // Captured at the press, so that a release outside the box still reaches it.
        event.currentTarget.setPointerCapture(event.pointerId);
        dragRef.current = {
            pointerId: event.pointerId,
            startY: event.clientY,
            startPercent: percent,
            sentPercent: percent,
            moved: false,
        };
    }

    function move(event: PointerEvent<HTMLInputElement>): void {
        const drag = dragRef.current;
        if (drag?.pointerId !== event.pointerId) {
            return;
        }
        // `pointerup` waits for the last button, so the primary one can be let go without it.
        if (event.buttons % 2 === 0) {
            end(event, onRelease);
            return;
        }
        const travel = drag.startY - event.clientY;
        if (!drag.moved && Math.abs(travel) < DRAG_SLOP_PX) {
            return;
        }
        drag.moved = true;
        onMoved();

        const next = clampPercent(drag.startPercent + travel * PERCENT_PER_PIXEL);
        if (next !== drag.sentPercent) {
            drag.sentPercent = next;
            onStep(next / 100);
        }
    }

    function end(event: PointerEvent<HTMLInputElement>, finish: () => void): void {
        const drag = dragRef.current;
        if (drag?.pointerId !== event.pointerId) {
            return;
        }
        dragRef.current = null;
        if (drag.moved) {
            event.currentTarget.select();
            finish();
        }
    }

    return {
        isRunning: () => dragRef.current?.moved === true,
        drop: () => {
            dragRef.current = null;
        },
        handlers: {
            onPointerDown: start,
            onPointerMove: move,
            onPointerUp: (event: PointerEvent<HTMLInputElement>) => end(event, onRelease),
            onPointerCancel: (event: PointerEvent<HTMLInputElement>) => end(event, onCancel),
            // After a release or a cancel the drag is already over, and this finds none.
            onLostPointerCapture: (event: PointerEvent<HTMLInputElement>) => end(event, onCancel),
        },
    };
}

/** What is being typed in the box, until it is entered or given up. */
function usePercentDraft(percent: number, onType: (value: number) => void) {
    const [draft, setDraft] = useState<string | null>(null);
    const inputRef = useRef<HTMLInputElement>(null);

    // A new text leaves the caret at its end, where the next typing would add to the old value.
    useLayoutEffect(() => {
        const input = inputRef.current;
        if (draft === null && input !== null && document.activeElement === input) {
            input.select();
        }
    }, [draft, percent]);

    function enterDraft(): void {
        const typed = draft === null ? null : typedPercent(draft);
        setDraft(null);
        if (typed !== null && typed !== percent) {
            onType(typed / 100);
        }
    }

    return { inputRef, draft, setDraft, enterDraft };
}

/** A percentage in a small box: typed, stepped with the arrow keys or dragged up and down. */
export const PercentBox = (props: PercentBoxProps): ReactElement => {
    const { label, value, disabled, description, onStep, onRelease, onType, onCancel } = props;
    const percent = clampPercent(value * 100);
    const { inputRef, draft, setDraft, enterDraft } = usePercentDraft(percent, onType);
    const drag = usePercentDrag(percent, props, () => setDraft(null));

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
            if (next !== percent) {
                onStep(next / 100);
            }
        }
    }

    return (
        <DawCompactInput
            ref={inputRef}
            type="text"
            role="spinbutton"
            inputMode="numeric"
            align="center"
            monospace
            className={cn('w-[38px] shrink-0 cursor-ns-resize touch-none px-0 select-none', FORCED_EDGE_CLASS_NAME)}
            aria-label={label}
            // With nothing being typed, Undo and Redo in this field are the project's.
            data-value-field={draft === null ? '' : undefined}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            aria-valuetext={`${percent}%`}
            title={description}
            disabled={disabled}
            value={draft ?? `${percent}%`}
            onFocus={(event) => event.currentTarget.select()}
            // A press puts the caret down, so a click that neither dragged nor is mid-typing selects it all again.
            onClick={(event) => {
                if (draft === null) {
                    event.currentTarget.select();
                }
            }}
            // A native drag of the selected text would cancel the pointer that drags the value.
            onDragStart={(event) => event.preventDefault()}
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
            {...drag.handlers}
        />
    );
};
