import {
    type KeyboardEvent,
    type MouseEvent,
    type ReactElement,
    type RefObject,
    useLayoutEffect,
    useRef,
    useState,
} from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { isAppShortcut, useValueScrub } from './useValueScrub';

type ValueFieldProps = ClosedProps<{
    value: number;
    onChange: (val: number) => void;
    min?: number;
    max?: number;
    step?: number;
    fineStep?: number;
    unit?: string;
    label?: string;
    /**
     * Accessible name for the widget itself. Prefer it over labelling a wrapper:
     * `aria-label` on a role-less element has no ARIA mapping and is dropped, so
     * a wrapper label leaves the control anonymous to assistive tech.
     */
    ariaLabel?: string;
    /**
     * Id of the element carrying the reason this field is in the state it is in
     * — typically a lock reason the owner already renders visibly.
     *
     * Forwarded to the widget root, not to a wrapper, for the reason
     * `RotaryKnob`'s `title` is: the control and the explanation for its state
     * have to be the same node, or the explanation is visible only to sighted
     * mouse users. A badge rendered beside the field and referenced by nothing
     * is not announced, and `aria-readonly` is not announced on change either,
     * so without this a locked field silently stops responding.
     *
     * The owner supplies the live region; this only points at the text.
     */
    ariaDescribedBy?: string;
    onReset?: () => void;
    /**
     * When true the field is a readout only: dragging, keyboard adjustment and
     * double-click reset do nothing. Use it where the underlying value exists but
     * cannot be written from here, rather than leaving a control that quietly
     * writes elsewhere. Surfaced as `aria-readonly`, and the widget stays
     * focusable — a read-only control is still readable.
     */
    readOnly?: boolean;
    /**
     * `'live'` (default) reports every pointer move. `'release'` shows the
     * scrubbed value locally during the drag and reports it once, on release —
     * for values whose write is a transactional, undoable command, where one
     * history entry per pixel of drag is not a history.
     */
    commitMode?: 'live' | 'release';
    /**
     * With `commitMode="release"`, hears a drag before it is written: each new value on the way.
     * `onChange` still comes once, on release.
     */
    onPreview?: (val: number) => void;
    /**
     * A previewed drag has ended and nothing will be written: interrupted, taken off the page, or released
     * where it started. The owner puts back what it holds now, which may no longer be the drag's start.
     */
    onPreviewCancel?: () => void;
    /**
     * Names the saved state a `commitMode="release"` drag is worked from. When it changes under a drag, by
     * undo or another writer, the drag ends and writes nothing.
     */
    dragBasis?: string;
    /** `'panel'` stands as tall as `DawCompactSelect`'s panel size, for a field beside one. */
    size?: 'sm' | 'panel';
}>;

const SIZE_CLASS_NAMES: Record<NonNullable<ValueFieldProps['size']>, string> = {
    sm: 'px-[7px] py-[3px] text-[11px] leading-[15px]',
    panel: 'h-7 px-1.5 text-xs leading-[1.3]',
};

/** The spinbutton's classes, by its size and by whether it is dragged or read only. */
function fieldClassName({
    size = 'sm',
    isDragging,
    readOnly,
}: {
    size: ValueFieldProps['size'];
    isDragging: boolean;
    readOnly: boolean;
}): string {
    return cn(
        // `touch-none`: without it the browser claims a single-finger
        // drag as a scroll/pan gesture and answers our capture with
        // `pointercancel`, so the field cannot be scrubbed by touch at
        // all — measured as pointerdown → gotpointercapture →
        // pointercancel, zero `onChange`. `RotaryKnob` already carries
        // it. `select-none` only stops text selection; it does not
        // surrender the gesture.
        // The forced edge brings its own focus outline. A `focus-visible:outline-none` here would
        // outrank the edge and take both away.
        FORCED_EDGE_CLASS_NAME,
        'daw-recess flex items-center justify-center self-stretch rounded-sm whitespace-nowrap font-mono tabular-nums select-none touch-none outline-none focus-visible:ring-1 focus-visible:ring-ring',
        'transition-[color,box-shadow,border-color] duration-fast',
        'cursor-ns-resize',
        isDragging ? 'text-lit ring-1 ring-ring' : 'text-text-primary hover:text-lit',
        readOnly && 'cursor-default text-text-disabled hover:text-text-disabled',
        SIZE_CLASS_NAMES[size]
    );
}

/** The open number input's classes, matching the spinbutton recess and size. */
function inputClassName(size: ValueFieldProps['size'] = 'sm'): string {
    return cn(
        FORCED_EDGE_CLASS_NAME,
        'daw-recess w-full min-w-0 rounded-sm text-center font-mono tabular-nums text-text-primary outline-none ring-1 ring-ring',
        '[appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none',
        SIZE_CLASS_NAMES[size]
    );
}

type ParseValueFieldCommitInput = {
    text: string;
    value: number;
    min: number;
    max: number;
};

/** Parse, range-check, and round typed input; returns `null` when invalid or unchanged. */
function parseValueFieldCommit({ text, value, min, max }: ParseValueFieldCommitInput): number | null {
    const trimmed = text.trim();
    if (trimmed === '') {
        return null;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
        return null;
    }
    const rounded = Math.round(parsed * 100) / 100 + 0;
    const currentRounded = Math.round(value * 100) / 100 + 0;
    if (rounded === value || rounded === currentRounded) {
        return null;
    }
    return rounded;
}

type ValueFieldInputProps = {
    inputRef: RefObject<HTMLInputElement | null>;
    draft: string;
    min: number;
    max: number;
    ariaLabel: string | undefined;
    ariaDescribedBy: string | undefined;
    size: ValueFieldProps['size'];
    onDraftChange: (value: string) => void;
    onInputFocus: () => void;
    onInputBlur: (value: string) => void;
    onCommit: (value: string, shouldReturnFocus: boolean) => void;
    onCancel: () => void;
};

const ValueFieldInput = ({
    inputRef,
    draft,
    min,
    max,
    ariaLabel,
    ariaDescribedBy,
    size,
    onDraftChange,
    onInputFocus,
    onInputBlur,
    onCommit,
    onCancel,
}: ValueFieldInputProps): ReactElement => {
    const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
        // Space, digits and Escape belong to the open input rather than DAW shortcuts or popover dismiss.
        event.stopPropagation();
        if (event.nativeEvent.isComposing) {
            return;
        }
        if (event.key === 'Enter') {
            event.preventDefault();
            onCommit(event.currentTarget.value, true);
            return;
        }
        if (event.key === 'Escape') {
            event.preventDefault();
            onCancel();
        }
    };

    return (
        <input
            ref={inputRef}
            type="number"
            data-pending-edit=""
            value={draft}
            min={min}
            max={max}
            step="any"
            aria-label={ariaLabel}
            aria-describedby={ariaDescribedBy}
            onChange={(event) => onDraftChange(event.target.value)}
            onFocus={onInputFocus}
            onBlur={(event) => onInputBlur(event.currentTarget.value)}
            onKeyDown={handleKeyDown}
            className={inputClassName(size)}
        />
    );
};

function focusOpenedInput(input: HTMLInputElement | null, selectAll: boolean): void {
    if (!input) {
        return;
    }
    input.focus();
    if (selectAll) {
        input.select();
        return;
    }
    // A number field has no caret to move: a value written once it has focus leaves the caret behind it.
    const typed = input.value;
    input.value = '';
    input.value = typed;
}

type ValueFieldEntryOptions = {
    rootRef: RefObject<HTMLDivElement | null>;
    value: number;
    min: number;
    max: number;
    readOnly: boolean;
    onChange: (value: number) => void;
};

function useValueFieldEntry({ rootRef, value, min, max, readOnly, onChange }: ValueFieldEntryOptions) {
    const [draft, setDraft] = useState<string | null>(null);
    const [prevReadOnly, setPrevReadOnly] = useState(readOnly);
    const inputRef = useRef<HTMLInputElement>(null);
    const wasEditingRef = useRef(false);
    const selectOnOpenRef = useRef(false);
    const returnFocusRef = useRef(false);
    const inputFocusedRef = useRef(false);
    // Prevents a blur fired during Enter/Escape unmount from committing a second time.
    const settledRef = useRef(false);

    if (readOnly !== prevReadOnly) {
        setPrevReadOnly(readOnly);
        if (readOnly && draft !== null) {
            setDraft(null);
        }
    }

    useLayoutEffect(() => {
        if (draft !== null && !wasEditingRef.current) {
            wasEditingRef.current = true;
            focusOpenedInput(inputRef.current, selectOnOpenRef.current);
            return;
        }
        if (draft === null && wasEditingRef.current) {
            wasEditingRef.current = false;
            if (returnFocusRef.current || inputFocusedRef.current) {
                returnFocusRef.current = false;
                inputFocusedRef.current = false;
                rootRef.current?.focus();
            }
        }
    });

    const open = (initialDraft: string, selectAll: boolean): void => {
        settledRef.current = false;
        selectOnOpenRef.current = selectAll;
        returnFocusRef.current = false;
        setDraft(initialDraft);
    };

    const commit = (text: string, shouldReturnFocus: boolean): void => {
        if (settledRef.current) {
            return;
        }
        settledRef.current = true;
        returnFocusRef.current = shouldReturnFocus;
        setDraft(null);
        if (readOnly) {
            return;
        }
        const next = parseValueFieldCommit({ text, value, min, max });
        if (next !== null) {
            onChange(next);
        }
    };

    const cancel = (): void => {
        if (settledRef.current) {
            return;
        }
        settledRef.current = true;
        returnFocusRef.current = true;
        setDraft(null);
    };

    const onInputFocus = (): void => {
        inputFocusedRef.current = true;
    };

    const onInputBlur = (text: string): void => {
        inputFocusedRef.current = false;
        commit(text, false);
    };

    return { draft, setDraft, inputRef, open, commit, cancel, onInputFocus, onInputBlur };
}

type SpinbuttonHandlers = {
    onClick: (event: MouseEvent<HTMLDivElement>) => void;
    onDoubleClick: () => void;
    onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
};

type CreateSpinbuttonHandlersInput = {
    readOnly: boolean;
    onReset: (() => void) | undefined;
    roundedValue: number;
    isDragging: boolean;
    onScrubKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
    openEntry: (initialDraft: string, selectAll: boolean) => void;
};

function createSpinbuttonHandlers({
    readOnly,
    onReset,
    roundedValue,
    isDragging,
    onScrubKeyDown,
    openEntry,
}: CreateSpinbuttonHandlersInput): SpinbuttonHandlers {
    return {
        onClick: (event) => {
            event.currentTarget.focus();
        },
        onDoubleClick: () => {
            if (readOnly) {
                return;
            }
            if (onReset) {
                onReset();
                return;
            }
            openEntry(String(roundedValue), true);
        },
        onKeyDown: (event) => {
            if (!isAppShortcut(event) && !readOnly && !isDragging) {
                if (/^\d$/.test(event.key)) {
                    event.preventDefault();
                    event.stopPropagation();
                    openEntry(event.key, false);
                    return;
                }
                if (event.key === 'Enter' || event.key === 'F2') {
                    event.preventDefault();
                    event.stopPropagation();
                    openEntry(String(roundedValue), true);
                    return;
                }
            }
            onScrubKeyDown(event);
        },
    };
}

type ValueFieldSpinbuttonProps = {
    rootRef: RefObject<HTMLDivElement | null>;
    scrub: ReturnType<typeof useValueScrub>;
    roundedValue: number;
    min: number;
    max: number;
    unit: string;
    ariaLabel: string | undefined;
    ariaDescribedBy: string | undefined;
    readOnly: boolean;
    size: ValueFieldProps['size'];
    handlers: SpinbuttonHandlers;
};

const ValueFieldSpinbutton = ({
    rootRef,
    scrub,
    roundedValue,
    min,
    max,
    unit,
    ariaLabel,
    ariaDescribedBy,
    readOnly,
    size,
    handlers,
}: ValueFieldSpinbuttonProps): ReactElement => (
    <div
        role="spinbutton"
        tabIndex={0}
        aria-label={ariaLabel}
        aria-describedby={ariaDescribedBy}
        aria-valuenow={roundedValue}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuetext={`${roundedValue}${unit}`}
        aria-readonly={readOnly}
        ref={rootRef}
        onPointerDown={scrub.onPointerDown}
        onPointerMove={scrub.onPointerMove}
        onPointerUp={scrub.onPointerUp}
        onPointerCancel={scrub.onPointerInterrupt}
        onLostPointerCapture={scrub.onPointerInterrupt}
        onClick={handlers.onClick}
        onDoubleClick={handlers.onDoubleClick}
        onKeyDown={handlers.onKeyDown}
        className={fieldClassName({ size, isDragging: scrub.isDragging, readOnly })}
    >
        {roundedValue}
        {unit}
    </div>
);

type ValueFieldControlProps = {
    rootRef: RefObject<HTMLDivElement | null>;
    scrub: ReturnType<typeof useValueScrub>;
    entry: ReturnType<typeof useValueFieldEntry>;
    roundedValue: number;
    min: number;
    max: number;
    unit: string;
    ariaLabel: string | undefined;
    ariaDescribedBy: string | undefined;
    readOnly: boolean;
    size: ValueFieldProps['size'];
    handlers: SpinbuttonHandlers;
};

const ValueFieldControl = ({
    rootRef,
    scrub,
    entry,
    roundedValue,
    min,
    max,
    unit,
    ariaLabel,
    ariaDescribedBy,
    readOnly,
    size,
    handlers,
}: ValueFieldControlProps): ReactElement => {
    if (entry.draft !== null) {
        return (
            <ValueFieldInput
                inputRef={entry.inputRef}
                draft={entry.draft}
                min={min}
                max={max}
                ariaLabel={ariaLabel}
                ariaDescribedBy={ariaDescribedBy}
                size={size}
                onDraftChange={entry.setDraft}
                onInputFocus={entry.onInputFocus}
                onInputBlur={entry.onInputBlur}
                onCommit={entry.commit}
                onCancel={entry.cancel}
            />
        );
    }

    return (
        <ValueFieldSpinbutton
            rootRef={rootRef}
            scrub={scrub}
            roundedValue={roundedValue}
            min={min}
            max={max}
            unit={unit}
            ariaLabel={ariaLabel}
            ariaDescribedBy={ariaDescribedBy}
            readOnly={readOnly}
            size={size}
            handlers={handlers}
        />
    );
};

/**
 * ValueField / ScrubField
 * Drag to scrub vertically/horizontally, double-click to reset,
 * Shift-drag for fine tuning. Arrow keys / Home / End adjust from the keyboard.
 */
export const ValueField = ({
    value,
    onChange,
    min = -100,
    max = 100,
    step = 1,
    fineStep = 0.1,
    unit = '',
    label,
    ariaLabel,
    ariaDescribedBy,
    onReset,
    readOnly = false,
    commitMode = 'live',
    onPreview,
    onPreviewCancel,
    dragBasis,
    size,
}: ValueFieldProps): ReactElement => {
    const rootRef = useRef<HTMLDivElement>(null);
    const scrub = useValueScrub({
        rootRef,
        value,
        min,
        max,
        step,
        fineStep,
        readOnly,
        commitMode,
        onChange,
        onPreview,
        onPreviewCancel,
        dragBasis,
    });
    const entry = useValueFieldEntry({ rootRef, value, min, max, readOnly, onChange });

    let displayValue = value;
    if (scrub.pendingValue !== null) {
        displayValue = scrub.pendingValue;
    }
    const roundedValue = Math.round(displayValue * 100) / 100;
    const resolvedAriaLabel = ariaLabel ?? label;
    const spinbuttonHandlers = createSpinbuttonHandlers({
        readOnly,
        onReset,
        roundedValue,
        isDragging: scrub.isDragging,
        onScrubKeyDown: scrub.onKeyDown,
        openEntry: entry.open,
    });

    return (
        <div className="flex flex-col items-center gap-0.5 group">
            {label ? <span className="mb-0.5 text-caption leading-tight text-text-tertiary">{label}</span> : null}
            <ValueFieldControl
                rootRef={rootRef}
                scrub={scrub}
                entry={entry}
                roundedValue={roundedValue}
                min={min}
                max={max}
                unit={unit}
                ariaLabel={resolvedAriaLabel}
                ariaDescribedBy={ariaDescribedBy}
                readOnly={readOnly}
                size={size}
                handlers={spinbuttonHandlers}
            />
        </div>
    );
};
