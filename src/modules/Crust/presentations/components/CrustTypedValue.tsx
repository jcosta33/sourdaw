import { type ReactElement, useRef, useState } from 'react';

import { SliderValueEntry } from '#/components/ui/slider-value-entry';

/** The number the text stands for, or `null` for text that writes nothing. */
const readTypedNumber = (text: string): number | null => {
    // `Number` reads blank text as 0, which nobody typed.
    if (text.trim() === '') {
        return null;
    }
    const typed = Number(text);
    return Number.isNaN(typed) ? null : typed;
};

/** A knob's printed value as a button that opens a box to type a whole number in its range. */
export const CrustTypedValue = ({
    name,
    value,
    valueText,
    min,
    max,
    onType,
}: {
    name: string;
    value: number;
    valueText: string;
    min: number;
    max: number;
    onType: (next: number) => void;
}): ReactElement => {
    const [opening, setOpening] = useState<{ text: string } | null>(null);
    const buttonRef = useRef<HTMLButtonElement>(null);
    const isEditedRef = useRef(false);

    const accept = (typed: number): void => {
        const next = Math.round(Math.max(min, Math.min(max, typed)));
        // Unedited text may be older than the value, which another source can change while the box is open.
        if (isEditedRef.current && next !== value) {
            onType(next);
        }
    };
    const close = (): void => {
        isEditedRef.current = false;
        setOpening(null);
    };
    const closeByKey = (): void => {
        close();
        buttonRef.current?.focus();
    };

    return (
        <span className="relative block">
            <button
                ref={buttonRef}
                type="button"
                aria-label={`Type ${name}`}
                className="block cursor-pointer focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-border-focus"
                onClick={() => setOpening({ text: String(Math.round(value)) })}
            >
                {valueText}
            </button>
            {opening === null ? null : (
                // As wide as the box, and centred, so that the box lies over the value.
                <span
                    className="absolute inset-y-0 left-1/2 w-12 -translate-x-1/2"
                    // Focus that left for no other control comes back. Focus moved to a control stays there.
                    onBlur={(event) => {
                        if (event.relatedTarget === null) {
                            buttonRef.current?.focus();
                        }
                    }}
                    // Focus is on the button again before Enter's default action, which would press it.
                    onKeyDownCapture={(event) => {
                        if (event.key === 'Enter') {
                            event.preventDefault();
                        }
                    }}
                    onChange={() => {
                        isEditedRef.current = true;
                    }}
                >
                    <SliderValueEntry
                        opening={opening}
                        label={name}
                        place={{ rowThumbWidth: 48, value, min, max }}
                        read={readTypedNumber}
                        onAccept={accept}
                        onClose={close}
                        onEndByKey={closeByKey}
                    />
                </span>
            )}
        </span>
    );
};
