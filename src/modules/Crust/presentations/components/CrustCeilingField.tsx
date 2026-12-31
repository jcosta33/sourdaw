import { type ReactElement, useState } from 'react';

import { Input } from '#/components/ui/input';

/** The gesture a typed ceiling is: it opens with the field, previews as it is typed and ends once. */
export type CrustCeilingEntry = {
    start: () => void;
    preview: (value: number) => void;
    settle: () => void;
    cancel: () => void;
};

const MIN_DB = -6;
const MAX_DB = 0;
const STEP_DB = 0.1;

/** The way an arrow key moves the figure, or null for any other key. */
function arrowStep(key: string): number | null {
    if (key === 'ArrowUp') {
        return STEP_DB;
    }
    if (key === 'ArrowDown') {
        return -STEP_DB;
    }
    return null;
}

/** A figure as the field shows it, with a true minus sign. */
const toFieldText = (value: number): string => String(value).replace('-', '−');

/** What was typed as a number, with either minus sign and either decimal mark, or null if it is none. */
function typedNumber(text: string): number | null {
    const plain = text.trim().replace('−', '-').replace(',', '.');
    if (plain === '' || !Number.isFinite(Number(plain))) {
        return null;
    }
    return Number(plain);
}

/** One arrow key's step from a figure, held within the ceiling's range. */
function steppedCeiling(from: number, step: number): number {
    return Math.min(MAX_DB, Math.max(MIN_DB, Number((from + step).toFixed(1))));
}

/** The ceiling's value under its label, which can be typed over. */
export const CrustCeilingField = ({
    ceiling,
    entry,
}: {
    ceiling: number;
    entry: CrustCeilingEntry;
}): ReactElement => {
    const [draft, setDraft] = useState<string | null>(null);

    function takeText(text: string): void {
        if (draft === null) {
            entry.start();
        }
        setDraft(text);
        const value = typedNumber(text);
        if (value !== null) {
            entry.preview(value);
        }
    }

    function finish(text: string): void {
        if (typedNumber(text) === null) {
            entry.cancel();
        } else {
            entry.settle();
        }
        setDraft(null);
    }

    return (
        // The label takes the whole two lines, so a press anywhere on them reaches the field.
        <label className="flex cursor-text flex-col items-end whitespace-nowrap">
            <span className="text-muted-foreground">Ceiling</span>
            <span className="flex items-center gap-0.5 text-foreground">
                {/* A number field takes no true minus sign, so this is a text field with a number field's keys. */}
                <Input
                    variant="inline"
                    type="text"
                    inputMode="decimal"
                    role="spinbutton"
                    aria-valuemin={MIN_DB}
                    aria-valuemax={MAX_DB}
                    aria-valuenow={ceiling}
                    value={draft ?? toFieldText(ceiling)}
                    aria-label="Output ceiling in dBTP"
                    className="h-3.5 min-h-0 w-8 text-right tabular-nums"
                    onFocus={() => {
                        entry.start();
                        setDraft(toFieldText(ceiling));
                    }}
                    onChange={(event) => takeText(event.target.value)}
                    onBlur={(event) => finish(event.currentTarget.value)}
                    onKeyDown={(event) => {
                        const step = arrowStep(event.key);
                        if (step !== null) {
                            event.preventDefault();
                            const from = typedNumber(event.currentTarget.value) ?? ceiling;
                            takeText(toFieldText(steppedCeiling(from, step)));
                        } else if (event.key === 'Enter') {
                            event.preventDefault();
                            finish(event.currentTarget.value);
                        } else if (event.key === 'Escape') {
                            event.preventDefault();
                            entry.cancel();
                            setDraft(null);
                        }
                    }}
                />
                <span>dBTP</span>
            </span>
        </label>
    );
};
