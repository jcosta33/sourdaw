import {
    type KeyboardEvent,
    type PointerEvent,
    type ReactElement,
    type RefObject,
    useLayoutEffect,
    useRef,
    useState,
} from 'react';

type ClipCompactFieldReadOnlyProps = {
    label: string;
    ariaLabel?: string;
    displayValue: string;
    readOnly: true;
};

type ClipCompactFieldInteractiveProps = {
    label: string;
    ariaLabel?: string;
    displayValue: string;
    readOnly?: false;
    value: number;
    min: number;
    max: number;
    step: number;
    coarseStep?: number;
    formatInput?: (value: number) => string;
    parseInput?: (text: string) => number | null;
    onPreview?: (value: number) => void;
    onPreviewCancel?: () => void;
    onCommit: (value: number) => void;
};

type ClipCompactFieldProps = ClipCompactFieldReadOnlyProps | ClipCompactFieldInteractiveProps;

const FIELD_BOX_CLASS_NAME =
    'flex h-[26px] items-center rounded-sm daw-recess px-[9px] text-xs leading-4 tabular-nums text-text-primary';

const INTERACTIVE_FIELD_CLASS_NAME = [
    FIELD_BOX_CLASS_NAME,
    'cursor-ew-resize select-none focus-visible:outline-solid focus-visible:outline-1 focus-visible:outline-ring',
].join(' ');

const DRAG_THRESHOLD_PX = 3;
const PX_PER_STEP = 6;

function snapAndClamp({ raw, min, max, step }: { raw: number; min: number; max: number; step: number }): number {
    if (!(step > 0)) {
        return Math.max(min, Math.min(max, raw));
    }
    const steps = Math.round((raw - min) / step);
    const snapped = Number((min + steps * step).toPrecision(12));
    return Math.max(min, Math.min(max, snapped));
}

function computeKeyedValue({
    key,
    value,
    min,
    max,
    step,
    stepSize,
}: {
    key: string;
    value: number;
    min: number;
    max: number;
    step: number;
    stepSize: number;
}): number | null {
    if (key === 'Home') {
        return min;
    }
    if (key === 'End') {
        return max;
    }
    if (key === 'ArrowUp' || key === 'ArrowRight') {
        return snapAndClamp({ raw: value + stepSize, min, max, step });
    }
    if (key === 'ArrowDown' || key === 'ArrowLeft') {
        return snapAndClamp({ raw: value - stepSize, min, max, step });
    }
    return null;
}

function parsePlainNumber(text: string): number | null {
    const trimmed = text.trim();
    if (trimmed === '') {
        return null;
    }
    const parsed = Number.parseFloat(trimmed.replaceAll('−', '-'));
    return Number.isFinite(parsed) ? parsed : null;
}

function parseAndClampWith({
    text,
    min,
    max,
    parseInput,
}: {
    text: string;
    min: number;
    max: number;
    parseInput?: (text: string) => number | null;
}): number | null {
    let parsed: number | null;
    if (parseInput !== undefined) {
        parsed = parseInput(text);
    } else {
        parsed = parsePlainNumber(text);
    }
    if (parsed === null || !Number.isFinite(parsed)) {
        return null;
    }
    return Math.max(min, Math.min(max, parsed));
}

function capturePointerSafe(element: HTMLElement, pointerId: number): void {
    try {
        element.setPointerCapture(pointerId);
    } catch (error) {
        void error;
    }
}

function releaseCaptureSafe(element: HTMLElement, pointerId: number): void {
    try {
        element.releasePointerCapture(pointerId);
    } catch (error) {
        void error;
    }
}

function isRemovalKey(event: KeyboardEvent<HTMLElement>): boolean {
    const isDeletion = event.key === 'Delete' || event.key === 'Backspace';
    return isDeletion && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
}

function isAppShortcut(event: KeyboardEvent<HTMLElement>): boolean {
    return event.metaKey || event.ctrlKey || event.altKey;
}

type DragState = {
    pointerId: number | null;
    startX: number;
    startValue: number;
    hasDragged: boolean;
    lastPreview: number;
};

type DragSessionParams = {
    value: number;
    min: number;
    max: number;
    step: number;
    onPreview?: (value: number) => void;
    onPreviewCancel?: () => void;
    onCommit: (value: number) => void;
};

function useHorizontalFieldDrag(params: DragSessionParams) {
    const { value, min, max, step, onPreview, onPreviewCancel, onCommit } = params;
    const [dragValue, setDragValue] = useState<number | null>(null);
    const stateRef = useRef<DragState>({
        pointerId: null,
        startX: 0,
        startValue: value,
        hasDragged: false,
        lastPreview: value,
    });

    const resetDrag = (element: HTMLElement, pointerId: number): void => {
        stateRef.current.pointerId = null;
        stateRef.current.hasDragged = false;
        setDragValue(null);
        releaseCaptureSafe(element, pointerId);
    };

    const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
        if (event.button !== 0 || stateRef.current.pointerId !== null) {
            return;
        }
        stateRef.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startValue: value,
            hasDragged: false,
            lastPreview: value,
        };
        capturePointerSafe(event.currentTarget, event.pointerId);
    };

    const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
        const drag = stateRef.current;
        if (event.pointerId !== drag.pointerId) {
            return;
        }
        const deltaX = event.clientX - drag.startX;
        if (!drag.hasDragged && Math.abs(deltaX) < DRAG_THRESHOLD_PX) {
            return;
        }
        drag.hasDragged = true;
        const stepDelta = (deltaX / PX_PER_STEP) * step;
        const next = snapAndClamp({ raw: drag.startValue + stepDelta, min, max, step });
        if (next !== drag.lastPreview) {
            drag.lastPreview = next;
            setDragValue(next);
            onPreview?.(next);
        }
    };

    const finishDrag = (event: PointerEvent<HTMLDivElement>, outcome: 'commit' | 'cancel'): void => {
        const drag = stateRef.current;
        if (event.pointerId !== drag.pointerId) {
            return;
        }
        const { hasDragged, lastPreview, startValue } = drag;
        resetDrag(event.currentTarget, event.pointerId);
        if (!hasDragged) {
            return;
        }
        if (outcome === 'cancel' || lastPreview === startValue) {
            onPreviewCancel?.();
            return;
        }
        onCommit(lastPreview);
    };

    return {
        dragValue,
        handlers: {
            onPointerDown,
            onPointerMove,
            onPointerUp: (event: PointerEvent<HTMLDivElement>) => finishDrag(event, 'commit'),
            onPointerCancel: (event: PointerEvent<HTMLDivElement>) => finishDrag(event, 'cancel'),
            onLostPointerCapture: (event: PointerEvent<HTMLDivElement>) => finishDrag(event, 'cancel'),
        },
    };
}

function useFieldTyping({
    value,
    min,
    max,
    sliderRef,
    inputRef,
    formatInput,
    parseInput,
    onCommit,
}: {
    value: number;
    min: number;
    max: number;
    sliderRef: RefObject<HTMLDivElement | null>;
    inputRef: RefObject<HTMLInputElement | null>;
    formatInput?: (value: number) => string;
    parseInput?: (text: string) => number | null;
    onCommit: (value: number) => void;
}) {
    const openedTextRef = useRef<string | null>(null);
    const didSelectRef = useRef(false);
    const shouldReturnFocusRef = useRef(false);
    const [draft, setDraft] = useState<string | null>(null);

    useLayoutEffect(() => {
        if (draft !== null && !didSelectRef.current) {
            didSelectRef.current = true;
            inputRef.current?.focus();
            inputRef.current?.select();
        }
        if (draft === null && shouldReturnFocusRef.current) {
            shouldReturnFocusRef.current = false;
            sliderRef.current?.focus();
        }
    });

    const open = (): void => {
        let initial = String(value);
        if (formatInput !== undefined) {
            initial = formatInput(value);
        }
        openedTextRef.current = initial;
        didSelectRef.current = false;
        setDraft(initial);
    };

    const accept = (text: string): void => {
        const openedText = openedTextRef.current;
        if (openedText === null) {
            return;
        }
        openedTextRef.current = null;
        setDraft(null);
        if (text === openedText) {
            return;
        }
        const next = parseAndClampWith({ text, min, max, parseInput });
        if (next !== null && next !== value) {
            onCommit(next);
        }
    };

    const cancel = (): void => {
        openedTextRef.current = null;
        setDraft(null);
    };

    const returnFocus = (): void => {
        shouldReturnFocusRef.current = true;
    };

    return { draft, setDraft, open, accept, cancel, returnFocus };
}

type CompactFieldInputProps = {
    inputRef: RefObject<HTMLInputElement | null>;
    accessibleName: string;
    draft: string;
    onDraftChange: (text: string) => void;
    onCommit: (text: string) => void;
    onCancel: () => void;
    onReturnFocus: () => void;
};

function CompactFieldInput({
    inputRef,
    accessibleName,
    draft,
    onDraftChange,
    onCommit,
    onCancel,
    onReturnFocus,
}: CompactFieldInputProps): ReactElement {
    const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing) {
            return;
        }
        if (event.key === 'Enter') {
            event.preventDefault();
            onReturnFocus();
            onCommit(draft);
        } else if (event.key === 'Escape') {
            event.preventDefault();
            onReturnFocus();
            onCancel();
        }
    };

    return (
        <input
            ref={inputRef}
            type="text"
            aria-label={accessibleName}
            value={draft}
            onChange={(event) => onDraftChange(event.target.value)}
            onBlur={() => onCommit(draft)}
            onKeyDown={handleInputKeyDown}
            className={`${FIELD_BOX_CLASS_NAME} w-full bg-transparent outline-solid outline-1 outline-ring`}
        />
    );
}

function InteractiveCompactField({
    label,
    ariaLabel,
    displayValue,
    value,
    min,
    max,
    step,
    coarseStep,
    formatInput,
    parseInput,
    onPreview,
    onPreviewCancel,
    onCommit,
}: ClipCompactFieldInteractiveProps): ReactElement {
    const accessibleName = ariaLabel ?? label;
    const sliderRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const drag = useHorizontalFieldDrag({ value, min, max, step, onPreview, onPreviewCancel, onCommit });
    const typing = useFieldTyping({ value, min, max, sliderRef, inputRef, formatInput, parseInput, onCommit });
    const shownValue = drag.dragValue ?? value;

    const handleSliderKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
        if (isRemovalKey(event)) {
            event.preventDefault();
            event.stopPropagation();
            return;
        }
        if (isAppShortcut(event)) {
            return;
        }
        if (event.key === 'Enter') {
            event.preventDefault();
            event.stopPropagation();
            typing.open();
            return;
        }
        const stepSize = event.shiftKey ? (coarseStep ?? step * 4) : step;
        const next = computeKeyedValue({ key: event.key, value, min, max, step, stepSize });
        if (next === null) {
            return;
        }
        event.preventDefault();
        if (next !== value) {
            onCommit(next);
        }
    };

    return (
        <div className="flex min-w-0 flex-col gap-1">
            <span className="text-[11px] leading-[14px] text-text-tertiary">{label}</span>
            {typing.draft !== null ? (
                <CompactFieldInput
                    inputRef={inputRef}
                    accessibleName={accessibleName}
                    draft={typing.draft}
                    onDraftChange={typing.setDraft}
                    onCommit={typing.accept}
                    onCancel={typing.cancel}
                    onReturnFocus={typing.returnFocus}
                />
            ) : (
                <div
                    ref={sliderRef}
                    role="slider"
                    tabIndex={0}
                    aria-label={accessibleName}
                    aria-valuenow={shownValue}
                    aria-valuemin={min}
                    aria-valuemax={max}
                    aria-valuetext={displayValue}
                    className={INTERACTIVE_FIELD_CLASS_NAME}
                    onKeyDown={handleSliderKeyDown}
                    onDoubleClick={typing.open}
                    {...drag.handlers}
                >
                    <span className="truncate">{displayValue}</span>
                </div>
            )}
        </div>
    );
}

export const ClipCompactField = (props: ClipCompactFieldProps): ReactElement => {
    if (props.readOnly) {
        return (
            <div className="flex min-w-0 flex-col gap-1">
                <span className="text-[11px] leading-[14px] text-text-tertiary">{props.label}</span>
                <span aria-label={props.ariaLabel ?? props.label} className={FIELD_BOX_CLASS_NAME}>
                    <span className="truncate">{props.displayValue}</span>
                </span>
            </div>
        );
    }

    return <InteractiveCompactField {...props} />;
};
