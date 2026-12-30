import { type ReactElement, useRef } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { useValueScrub } from './useValueScrub';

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

    const handleDoubleClick = () => {
        if (readOnly) {
            return;
        }
        if (onReset) {
            onReset();
        }
    };

    let displayValue = value;
    if (scrub.pendingValue !== null) {
        displayValue = scrub.pendingValue;
    }
    const roundedValue = Math.round(displayValue * 100) / 100;

    return (
        <div className="flex flex-col items-center gap-0.5 group">
            {label ? (
                <span className="mb-0.5 text-[11px] leading-[13.5px] font-semibold uppercase text-text-disabled">
                    {label}
                </span>
            ) : null}
            <div
                role="spinbutton"
                tabIndex={0}
                aria-label={ariaLabel ?? label}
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
                onDoubleClick={handleDoubleClick}
                onKeyDown={scrub.onKeyDown}
                className={fieldClassName({ size, isDragging: scrub.isDragging, readOnly })}
            >
                {roundedValue}
                {unit}
            </div>
        </div>
    );
};
