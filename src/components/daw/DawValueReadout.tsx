import {
    type ComponentProps,
    type KeyboardEvent,
    type MouseEvent,
    type PointerEvent,
    type ReactElement,
    type RefObject,
    type SyntheticEvent,
    useLayoutEffect,
    useRef,
    useState,
} from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { isMacPlatform } from '#/utils/platformCapabilities';
import { cn } from '#/utils/Styles/cn';

import { isAppShortcut, useValueScrub } from './useValueScrub';

type ReadoutPrint = { text: string; unit?: string };

type ReadoutValueProps = {
    value: number;
    min: number;
    max: number;
    step: number;
    fineStep?: number;
    format: (value: number) => ReadoutPrint;
    /** Reads typed text in the owner's own scale; `null` refuses it. */
    parse: (text: string) => number | null;
    /** The single write of a drag, key step, typed value or reset. */
    onChange: (value: number) => void;
    onPreview?: (value: number) => void;
    /** A previewed drag has ended and nothing will be written. */
    onPreviewCancel?: () => void;
    /** Names the saved state a drag is worked from. When it changes under a drag, the drag writes nothing. */
    dragBasis?: string;
    resetValue: number;
    readOnly?: boolean;
};

type DawValueReadoutProps = ClosedProps<
    Omit<ComponentProps<'div'>, 'aria-label' | 'children' | 'onChange' | 'role' | 'tabIndex'> &
        ReadoutValueProps & {
            /** The caption, and the accessible name. */
            label: string;
            ariaLabel?: string;
            ariaDescribedBy?: string;
            align?: 'left' | 'right';
        }
>;

type ElementHandlers = Pick<
    ComponentProps<'div'>,
    | 'onPointerDown'
    | 'onPointerMove'
    | 'onPointerUp'
    | 'onPointerCancel'
    | 'onLostPointerCapture'
    | 'onClick'
    | 'onDoubleClick'
    | 'onKeyDown'
>;

/** Travel that makes a press a drag, so the jitter of a click or double click writes nothing. */
const DRAG_START_DISTANCE_PX = 3;

const VALUE_TEXT_CLASS_NAME = 'text-[19px] leading-6 [font-weight:var(--weight-large)] tabular-nums';

function composeHandler<HandledEvent extends SyntheticEvent>(
    theirs: ((event: HandledEvent) => void) | undefined,
    ours: ((event: HandledEvent) => void) | undefined
): (event: HandledEvent) => void {
    return (event) => {
        theirs?.(event);
        if (event.defaultPrevented) {
            return;
        }
        ours?.(event);
    };
}

/** The element's handlers, each running the caller's first and the control's own unless that one claimed the event. */
function composeHandlers(theirs: ElementHandlers, ours: ElementHandlers): ElementHandlers {
    return {
        onPointerDown: composeHandler(theirs.onPointerDown, ours.onPointerDown),
        onPointerMove: composeHandler(theirs.onPointerMove, ours.onPointerMove),
        onPointerUp: composeHandler(theirs.onPointerUp, ours.onPointerUp),
        onPointerCancel: composeHandler(theirs.onPointerCancel, ours.onPointerCancel),
        onLostPointerCapture: composeHandler(theirs.onLostPointerCapture, ours.onLostPointerCapture),
        onClick: composeHandler(theirs.onClick, ours.onClick),
        onDoubleClick: composeHandler(theirs.onDoubleClick, ours.onDoubleClick),
        onKeyDown: composeHandler(theirs.onKeyDown, ours.onKeyDown),
    };
}

/** The text being typed, or `null` while nothing is. */
function useTypedEntry({
    value,
    min,
    max,
    format,
    parse,
    onChange,
    readOnly,
    focusControl,
}: Pick<ReadoutValueProps, 'value' | 'min' | 'max' | 'format' | 'parse' | 'onChange'> & {
    readOnly: boolean;
    focusControl: () => void;
}) {
    const [draft, setDraft] = useState<string | null>(null);
    /** The text the entry opened with; `null` once it has been settled. */
    const openedTextRef = useRef<string | null>(null);
    const inputRef = useRef<HTMLInputElement>(null);

    const close = (): void => {
        openedTextRef.current = null;
        setDraft(null);
    };

    // Turning read-only discards the entry. Removing a focused input would drop focus to the page.
    useLayoutEffect(() => {
        if (!readOnly || openedTextRef.current === null) {
            return;
        }
        const input = inputRef.current;
        const hadFocus = input !== null && input.ownerDocument.activeElement === input;
        close();
        if (hadFocus) {
            focusControl();
        }
    });

    const open = (): void => {
        const { text } = format(value);
        openedTextRef.current = text;
        setDraft(text);
    };

    const accept = (text: string): void => {
        const openedText = openedTextRef.current;
        // Returning focus to the control blurs the input, which must not settle the entry a second time.
        if (openedText === null) {
            return;
        }
        close();
        // Untouched text is not parsed: the print may be rounded, and reading it back would write that.
        if (readOnly || text === openedText) {
            return;
        }
        const parsed = parse(text);
        // `NaN` would pass through the clamp and be written; the infinities are held at an end.
        if (parsed === null || Number.isNaN(parsed)) {
            return;
        }
        const next = Math.min(max, Math.max(min, parsed));
        if (next !== value) {
            onChange(next);
        }
    };

    const submit = (text: string): void => {
        accept(text);
        focusControl();
    };

    const cancel = (): void => {
        close();
        focusControl();
    };

    return { draft, setDraft, inputRef, open, accept, submit, cancel };
}

/** Which gesture a pointer or key event on the control is. */
function useReadoutGestures({
    scrub,
    isTyping,
    openEntry,
    reset,
}: {
    scrub: ReturnType<typeof useValueScrub>;
    isTyping: boolean;
    openEntry: () => void;
    reset: () => void;
}): ElementHandlers {
    const pressPointerIdRef = useRef<number | null>(null);
    const pressYRef = useRef(0);
    const hasDraggedRef = useRef(false);
    const pressedWhileTypingRef = useRef(false);

    return {
        onPointerDown: (event: PointerEvent<HTMLDivElement>) => {
            if (!scrub.isDragging) {
                pressPointerIdRef.current = event.pointerId;
                pressYRef.current = event.clientY;
                hasDraggedRef.current = false;
                pressedWhileTypingRef.current = isTyping;
            }
            // A press while typing only settles the entry, by taking its focus. A modified press is a
            // reset or, on a Mac with Ctrl, the context menu.
            if (isTyping || event.metaKey || event.ctrlKey) {
                return;
            }
            scrub.onPointerDown(event);
        },
        onPointerMove: (event: PointerEvent<HTMLDivElement>) => {
            if (event.pointerId !== pressPointerIdRef.current) {
                return;
            }
            const travel = Math.abs(event.clientY - pressYRef.current);
            if (!hasDraggedRef.current && travel < DRAG_START_DISTANCE_PX) {
                return;
            }
            hasDraggedRef.current = true;
            scrub.onPointerMove(event);
        },
        onPointerUp: scrub.onPointerUp,
        onPointerCancel: scrub.onPointerInterrupt,
        onLostPointerCapture: scrub.onPointerInterrupt,
        onClick: (event: MouseEvent<HTMLDivElement>) => {
            const hasResetModifier = isMacPlatform() ? event.metaKey : event.ctrlKey;
            if (hasResetModifier && !hasDraggedRef.current && !pressedWhileTypingRef.current) {
                reset();
            }
        },
        onDoubleClick: (event: MouseEvent<HTMLDivElement>) => {
            if (event.metaKey || event.ctrlKey || hasDraggedRef.current) {
                return;
            }
            openEntry();
        },
        onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
            if (isAppShortcut(event)) {
                return;
            }
            if (event.key === 'Delete' || event.key === 'Backspace') {
                event.preventDefault();
                reset();
                return;
            }
            if (event.key === 'Enter') {
                event.preventDefault();
                openEntry();
                return;
            }
            scrub.onKeyDown(event);
        },
    };
}

/** The scrub, typing and reset of one readout. */
function useReadoutControl({
    rootRef,
    value,
    min,
    max,
    step,
    fineStep = step / 10,
    format,
    parse,
    onChange,
    onPreview,
    onPreviewCancel,
    dragBasis,
    resetValue,
    readOnly,
}: ReadoutValueProps & { rootRef: RefObject<HTMLDivElement | null>; readOnly: boolean }) {
    const scrub = useValueScrub({
        rootRef,
        value,
        min,
        max,
        step,
        fineStep,
        readOnly,
        commitMode: 'release',
        onChange,
        onPreview,
        onPreviewCancel,
        dragBasis,
    });
    const focusControl = (): void => rootRef.current?.focus();
    const entry = useTypedEntry({ value, min, max, format, parse, onChange, readOnly, focusControl });

    const openEntry = (): void => {
        if (readOnly || scrub.isDragging) {
            return;
        }
        entry.open();
    };
    const reset = (): void => {
        if (readOnly || scrub.isDragging || resetValue === value) {
            return;
        }
        onChange(resetValue);
    };
    const handlers = useReadoutGestures({ scrub, isTyping: entry.draft !== null, openEntry, reset });

    return { handlers, entry, isDragging: scrub.isDragging, shownValue: scrub.pendingValue ?? value };
}

function readoutClassName({ isDragging, readOnly }: { isDragging: boolean; readOnly: boolean }): string {
    return cn(
        'flex touch-none flex-col gap-1 rounded-sm font-sans select-none',
        // A real outline, so forced colours keep it.
        'focus-visible:outline-solid focus-visible:outline-1 focus-visible:outline-offset-1 focus-visible:outline-ring',
        'cursor-ns-resize text-text-primary hover:text-lit',
        isDragging && 'text-lit',
        readOnly && 'cursor-default text-text-secondary hover:text-text-secondary'
    );
}

function ReadoutFace({
    label,
    print: { text, unit },
    isTyping,
}: {
    label: string;
    print: ReadoutPrint;
    isTyping: boolean;
}): ReactElement {
    return (
        <>
            <span className="text-caption leading-[15px] text-text-tertiary">{label}</span>
            <span
                className={cn(
                    'flex items-baseline gap-0.5 whitespace-nowrap',
                    VALUE_TEXT_CLASS_NAME,
                    // Hidden rather than removed, so typing shifts nothing.
                    isTyping && 'invisible'
                )}
            >
                <span>{text}</span>
                {/* A taller line of its own would hang below the value's and grow the row. */}
                {unit ? <span className="text-caption leading-none text-text-tertiary">{unit}</span> : null}
            </span>
        </>
    );
}

type ReadoutEntryProps = {
    inputRef: RefObject<HTMLInputElement | null>;
    accessibleName: string;
    align: 'left' | 'right';
    draft: string;
    onDraftChange: (text: string) => void;
    onAccept: (text: string) => void;
    onSubmit: (text: string) => void;
    onCancel: () => void;
};

function ReadoutEntry({
    inputRef,
    accessibleName,
    align,
    draft,
    onDraftChange,
    onAccept,
    onSubmit,
    onCancel,
}: ReadoutEntryProps): ReactElement {
    useLayoutEffect(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
    }, [inputRef]);

    const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing) {
            return;
        }
        if (event.key === 'Enter') {
            event.preventDefault();
            onSubmit(draft);
        } else if (event.key === 'Escape') {
            event.preventDefault();
            onCancel();
        }
    };

    return (
        <input
            ref={inputRef}
            aria-label={accessibleName}
            value={draft}
            onChange={(event) => onDraftChange(event.target.value)}
            onBlur={(event) => {
                // Still the active element: the window lost focus, not the field, so the entry stays open.
                if (event.currentTarget.ownerDocument.activeElement !== event.currentTarget) {
                    onAccept(draft);
                }
            }}
            onKeyDown={handleKeyDown}
            className={cn(
                // Named here: an input takes the font around the control, which can differ from the value's.
                'absolute bottom-0 h-6 w-full min-w-[6ch] rounded-sm bg-transparent p-0 font-sans text-text-primary',
                'outline-solid outline-1 outline-offset-1 outline-ring',
                VALUE_TEXT_CLASS_NAME,
                align === 'right' ? 'right-0 text-right' : 'left-0 text-left'
            )}
        />
    );
}

/** The typing input, mounted only while something is being typed. */
function ReadoutEntrySlot({
    entry,
    accessibleName,
    align,
}: {
    entry: ReturnType<typeof useTypedEntry>;
    accessibleName: string;
    align: 'left' | 'right';
}): ReactElement | null {
    if (entry.draft === null) {
        return null;
    }
    return (
        <ReadoutEntry
            inputRef={entry.inputRef}
            accessibleName={accessibleName}
            align={align}
            draft={entry.draft}
            onDraftChange={entry.setDraft}
            onAccept={entry.accept}
            onSubmit={entry.submit}
            onCancel={entry.cancel}
        />
    );
}

/**
 * A caption over a large value with its unit. Drag or the Arrow, Home and End keys change it, Shift makes
 * both fine; double click or Enter types it; Cmd click (Ctrl click off a Mac), Delete or Backspace resets it.
 */
export function DawValueReadout({
    label,
    ariaLabel,
    ariaDescribedBy,
    'aria-describedby': describedBy,
    align = 'left',
    ref,
    value,
    min,
    max,
    step,
    fineStep,
    format,
    parse,
    onChange,
    onPreview,
    onPreviewCancel,
    dragBasis,
    resetValue,
    readOnly = false,
    ...elementProps
}: DawValueReadoutProps): ReactElement {
    const rootRef = useRef<HTMLDivElement>(null);
    const { handlers, entry, isDragging, shownValue } = useReadoutControl({
        rootRef,
        value,
        min,
        max,
        step,
        fineStep,
        format,
        parse,
        onChange,
        onPreview,
        onPreviewCancel,
        dragBasis,
        resetValue,
        readOnly,
    });
    const print = format(shownValue);
    const isTyping = entry.draft !== null;
    const accessibleName = ariaLabel ?? label;

    const assignRootRef = (node: HTMLDivElement | null) => {
        rootRef.current = node;
        if (typeof ref === 'function') {
            return ref(node);
        }
        if (ref) {
            ref.current = node;
        }
        return undefined;
    };

    return (
        <div className={cn('relative w-fit', align === 'right' ? 'ml-auto text-right' : 'text-left')}>
            <div
                {...elementProps}
                {...composeHandlers(elementProps, handlers)}
                ref={assignRootRef}
                role="spinbutton"
                tabIndex={isTyping ? -1 : 0}
                aria-label={accessibleName}
                aria-describedby={ariaDescribedBy ?? describedBy}
                aria-valuenow={shownValue}
                aria-valuemin={min}
                aria-valuemax={max}
                aria-valuetext={[print.text, print.unit].filter(Boolean).join(' ')}
                aria-readonly={readOnly}
                className={cn(
                    readoutClassName({ isDragging, readOnly }),
                    align === 'right' ? 'items-end' : 'items-start'
                )}
            >
                <ReadoutFace label={label} print={print} isTyping={isTyping} />
            </div>
            <ReadoutEntrySlot entry={entry} accessibleName={accessibleName} align={align} />
        </div>
    );
}
