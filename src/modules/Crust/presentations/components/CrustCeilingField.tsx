import { type ReactElement, useState } from 'react';

import { Input } from '#/components/ui/input';

/** The gesture a typed ceiling is: it opens with the field, previews as it is typed and ends once. */
export type CrustCeilingEntry = {
    start: () => void;
    preview: (value: number) => void;
    settle: () => void;
    cancel: () => void;
};

const isNumberText = (text: string): boolean => text.trim() !== '' && Number.isFinite(Number(text));

/** The ceiling's value under its label, which can be typed over. */
export const CrustCeilingField = ({ ceiling, entry }: { ceiling: number; entry: CrustCeilingEntry }): ReactElement => {
    const [draft, setDraft] = useState<string | null>(null);

    function finish(text: string): void {
        if (isNumberText(text)) {
            entry.settle();
        } else {
            entry.cancel();
        }
        setDraft(null);
    }

    return (
        // The label takes the whole two lines, so a press anywhere on them reaches the field.
        <label className="flex cursor-text flex-col items-end whitespace-nowrap">
            <span className="text-muted-foreground">Ceiling</span>
            <span className="flex items-center gap-0.5 text-foreground">
                <Input
                    variant="inline"
                    type="number"
                    min={-6}
                    max={0}
                    step={0.1}
                    value={draft ?? ceiling}
                    aria-label="Output ceiling in dBTP"
                    className="h-3.5 min-h-0 w-8 text-right tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none"
                    onFocus={() => {
                        // A window that gets its focus back finds the field still open on what was typed.
                        if (draft !== null) {
                            return;
                        }
                        entry.start();
                        setDraft(String(ceiling));
                    }}
                    onChange={(event) => {
                        const text = event.target.value;
                        if (draft === null) {
                            entry.start();
                        }
                        setDraft(text);
                        if (isNumberText(text)) {
                            entry.preview(Number(text));
                        }
                    }}
                    onBlur={(event) => {
                        // A window or tab that loses focus leaves the field as the focused element: typing goes on.
                        if (document.activeElement !== event.currentTarget) {
                            finish(event.currentTarget.value);
                        }
                    }}
                    onKeyDown={(event) => {
                        if (event.key === 'Enter') {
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
