import { type KeyboardEvent, type ReactElement, useLayoutEffect, useRef, useState } from 'react';

import { Button } from '#/components/ui/button';

type SourceBpmFigureProps = {
    value: string;
    describedBy: string | undefined;
    takesFocus: boolean;
    onPress: () => void;
    onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
};

function SourceBpmFigure({ value, describedBy, takesFocus, onPress, onKeyDown }: SourceBpmFigureProps): ReactElement {
    const buttonRef = useRef<HTMLButtonElement>(null);

    useLayoutEffect(() => {
        if (takesFocus) {
            buttonRef.current?.focus();
        }
    }, [takesFocus]);

    return (
        <Button
            ref={buttonRef}
            variant="bare"
            size="bare"
            type="button"
            aria-label={`Source BPM ${value || 'unknown'}, type to change`}
            aria-describedby={describedBy}
            className="block text-left font-display text-[19px] [font-weight:var(--weight-large)] leading-6 text-screen-lit tabular-nums"
            onClick={onPress}
            onKeyDown={onKeyDown}
        >
            {value || '-'}
        </Button>
    );
}

type SourceBpmInputProps = {
    draft: string;
    /** Offers the whole figure for overtyping; otherwise the caret follows what the draft holds. */
    selectsDraft: boolean;
    describedBy: string | undefined;
    onDraftChange: (draft: string) => void;
    onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
    onLeave: (input: HTMLInputElement) => void;
};

function SourceBpmInput({
    draft,
    selectsDraft,
    describedBy,
    onDraftChange,
    onKeyDown,
    onLeave,
}: SourceBpmInputProps): ReactElement {
    const inputRef = useRef<HTMLInputElement>(null);

    useLayoutEffect(() => {
        const input = inputRef.current;
        if (!input) {
            return;
        }
        input.focus();
        if (selectsDraft) {
            input.select();
            return;
        }
        // A number field has no caret to move: a value written once it has focus leaves the caret behind it.
        const typed = input.value;
        input.value = '';
        input.value = typed;
    }, [selectsDraft]);

    return (
        <input
            ref={inputRef}
            type="number"
            min={20}
            max={400}
            step="any"
            inputMode="decimal"
            aria-label="Source BPM"
            aria-describedby={describedBy}
            className="h-6 w-13 rounded-sm bg-transparent font-display text-[19px] [font-weight:var(--weight-large)] leading-6 text-screen-lit tabular-nums outline-1 outline-ring outline-solid [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none"
            value={draft}
            onChange={(event) => onDraftChange(event.currentTarget.value)}
            onKeyDown={onKeyDown}
            onBlur={(event) => onLeave(event.currentTarget)}
        />
    );
}

type FieldState =
    { editing: false; takesFocus: boolean } | { editing: true; draft: string; openedBy: 'press' | 'digit' };

type SourceBpmFieldProps = {
    /** The session draft or the analysed tempo; empty when neither gives one. */
    value: string;
    onCommit: (draft: string) => void;
    /** True once the field refuses what was typed, false again when the editor reopens. */
    onRejectedChange: (rejected: boolean) => void;
    /** The element that says why Sync cannot use this value. */
    describedBy: string | undefined;
};

/** The source tempo as a figure that turns into its own input: Enter or leaving keeps, Escape does not. */
export function SourceBpmField({ value, onCommit, onRejectedChange, describedBy }: SourceBpmFieldProps): ReactElement {
    const [field, setField] = useState<FieldState>({ editing: false, takesFocus: false });
    // Removing a focused input blurs it, which must not keep what Escape just dropped.
    const closedByKeyRef = useRef(false);

    const open = (draft: string, openedBy: 'press' | 'digit'): void => {
        closedByKeyRef.current = false;
        onRejectedChange(false);
        setField({ editing: true, draft, openedBy });
    };
    const handleFigureKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
        if (!/^\d$/.test(event.key) || event.metaKey || event.ctrlKey || event.altKey) {
            return;
        }
        // The digit starts the new value, so no shortcut may take it as well.
        event.preventDefault();
        event.stopPropagation();
        open(event.key, 'digit');
    };
    const keep = (input: HTMLInputElement): void => {
        // Rejected text reads as empty, which would drop the value the musician had.
        if (input.validity.badInput) {
            onRejectedChange(true);
            return;
        }
        if (input.value !== value) {
            onCommit(input.value);
        }
    };
    const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
        if (event.key !== 'Enter' && event.key !== 'Escape') {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        closedByKeyRef.current = true;
        if (event.key === 'Enter') {
            keep(event.currentTarget);
        }
        setField({ editing: false, takesFocus: true });
    };
    const handleLeave = (input: HTMLInputElement): void => {
        if (closedByKeyRef.current) {
            return;
        }
        keep(input);
        setField({ editing: false, takesFocus: false });
    };

    return (
        <div className="min-w-0 text-left">
            {field.editing ? (
                <SourceBpmInput
                    draft={field.draft}
                    selectsDraft={field.openedBy === 'press'}
                    describedBy={describedBy}
                    onDraftChange={(draft) => setField({ editing: true, draft, openedBy: field.openedBy })}
                    onKeyDown={handleKeyDown}
                    onLeave={handleLeave}
                />
            ) : (
                <SourceBpmFigure
                    value={value}
                    describedBy={describedBy}
                    takesFocus={field.takesFocus}
                    onPress={() => open(value, 'press')}
                    onKeyDown={handleFigureKeyDown}
                />
            )}
            <span aria-hidden="true" className="block text-[11px] leading-[14px] text-screen-label">
                BPM
            </span>
        </div>
    );
}
