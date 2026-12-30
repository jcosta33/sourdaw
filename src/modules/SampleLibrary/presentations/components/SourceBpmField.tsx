import { type KeyboardEvent, type ReactElement, type Ref, useRef, useState } from 'react';

import { flushSync } from 'react-dom';

import { Button } from '#/components/ui/button';

type SourceBpmInputProps = {
    ref: Ref<HTMLInputElement>;
    draft: string;
    describedBy: string | undefined;
    onDraftChange: (draft: string) => void;
    onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
    onLeave: (typed: string) => void;
};

function SourceBpmInput({
    ref,
    draft,
    describedBy,
    onDraftChange,
    onKeyDown,
    onLeave,
}: SourceBpmInputProps): ReactElement {
    return (
        <input
            ref={ref}
            type="number"
            min={20}
            max={400}
            step="any"
            inputMode="decimal"
            aria-label="Source BPM"
            aria-describedby={describedBy}
            className="h-6 w-16 rounded-sm bg-transparent font-display text-[19px] [font-weight:var(--weight-large)] leading-6 text-screen-lit tabular-nums outline-1 outline-ring outline-solid [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none"
            value={draft}
            onChange={(event) => onDraftChange(event.currentTarget.value)}
            onKeyDown={onKeyDown}
            onBlur={(event) => onLeave(event.currentTarget.value)}
        />
    );
}

type SourceBpmFieldProps = {
    /** The session draft or the analysed tempo; empty when neither gives one. */
    value: string;
    onCommit: (draft: string) => void;
    /** The element that says why Sync cannot use this value. */
    describedBy: string | undefined;
};

/** The source tempo as a figure that turns into its own input: Enter or leaving keeps, Escape does not. */
export function SourceBpmField({ value, onCommit, describedBy }: SourceBpmFieldProps): ReactElement {
    const [draft, setDraft] = useState<string | null>(null);
    const buttonRef = useRef<HTMLButtonElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    // Removing a focused input blurs it, which must not keep what Escape just dropped.
    const closedByKeyRef = useRef(false);

    const openWith = (text: string): void => {
        closedByKeyRef.current = false;
        flushSync(() => setDraft(text));
        inputRef.current?.focus();
    };
    const openSelected = (): void => {
        openWith(value);
        inputRef.current?.select();
    };
    const handleFigureKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
        if (!/^\d$/.test(event.key) || event.metaKey || event.ctrlKey || event.altKey) {
            return;
        }
        // The digit starts the new value, so no shortcut may take it as well.
        event.preventDefault();
        event.stopPropagation();
        openWith('');
        // A value set once the field has focus leaves the caret behind it, so the next digit follows.
        flushSync(() => setDraft(event.key));
    };
    const keep = (typed: string): void => {
        if (typed !== value) {
            onCommit(typed);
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
            keep(event.currentTarget.value);
        }
        flushSync(() => setDraft(null));
        buttonRef.current?.focus();
    };
    const handleLeave = (typed: string): void => {
        if (closedByKeyRef.current) {
            return;
        }
        keep(typed);
        setDraft(null);
    };

    return (
        <div className="min-w-0 text-left">
            {draft === null ? (
                <Button
                    ref={buttonRef}
                    variant="bare"
                    size="bare"
                    type="button"
                    aria-label={`Source BPM ${value || 'unknown'}, type to change`}
                    aria-describedby={describedBy}
                    className="block text-left font-display text-[19px] [font-weight:var(--weight-large)] leading-6 text-screen-lit tabular-nums"
                    onClick={openSelected}
                    onKeyDown={handleFigureKeyDown}
                >
                    {value || '-'}
                </Button>
            ) : (
                <SourceBpmInput
                    ref={inputRef}
                    draft={draft}
                    describedBy={describedBy}
                    onDraftChange={setDraft}
                    onKeyDown={handleKeyDown}
                    onLeave={handleLeave}
                />
            )}
            <span aria-hidden="true" className="block text-[11px] leading-[14px] text-screen-label">
                BPM
            </span>
        </div>
    );
}
