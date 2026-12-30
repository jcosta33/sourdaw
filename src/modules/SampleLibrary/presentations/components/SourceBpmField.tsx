import { type KeyboardEvent, type ReactElement, useRef, useState } from 'react';

import { flushSync } from 'react-dom';

import { Button } from '#/components/ui/button';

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

    const open = (): void => {
        closedByKeyRef.current = false;
        flushSync(() => setDraft(value));
        inputRef.current?.focus();
        inputRef.current?.select();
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
                    className="block text-left font-display text-[19px] [font-weight:var(--weight-medium)] leading-6 text-screen-lit tabular-nums"
                    onClick={open}
                >
                    {value || '-'}
                </Button>
            ) : (
                <input
                    ref={inputRef}
                    type="number"
                    min={20}
                    max={400}
                    step="any"
                    inputMode="decimal"
                    aria-label="Source BPM"
                    aria-describedby={describedBy}
                    className="h-6 w-16 rounded-sm bg-transparent font-display text-[19px] [font-weight:var(--weight-medium)] leading-6 text-screen-lit tabular-nums outline-1 outline-ring outline-solid [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none"
                    value={draft}
                    onChange={(event) => setDraft(event.currentTarget.value)}
                    onKeyDown={handleKeyDown}
                    onBlur={(event) => {
                        if (closedByKeyRef.current) {
                            return;
                        }
                        keep(event.currentTarget.value);
                        setDraft(null);
                    }}
                />
            )}
            <span aria-hidden="true" className="block text-[11px] leading-[14px] text-screen-label">
                BPM
            </span>
        </div>
    );
}
