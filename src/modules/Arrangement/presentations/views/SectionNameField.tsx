import { type ReactElement, type SyntheticEvent, useEffect, useRef, useState } from 'react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';

type SectionNameFieldProps = {
    name: string;
    onFocus: () => void;
    /** `name` is null when the edit is cancelled; `returnFocus` when a key ended it. */
    onDone: (name: string | null, returnFocus: boolean) => void;
};

/** A press in the field is never a drag or a long press. */
const keepFromSection = (event: SyntheticEvent): void => {
    event.stopPropagation();
};

export const SectionNameField = ({ name, onFocus, onDone }: SectionNameFieldProps): ReactElement => {
    /** Null until typed in, so that an untouched field follows the name and writes nothing. */
    const [draft, setDraft] = useState<string | null>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    // A blur that follows Enter or Escape must not end the edit a second time.
    const doneRef = useRef(false);

    useEffect(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
    }, []);

    const finish = (value: string | null, returnFocus: boolean): void => {
        if (doneRef.current) {
            return;
        }
        doneRef.current = true;
        onDone(value, returnFocus);
    };

    return (
        <DawCompactInput
            ref={inputRef}
            size="micro"
            aria-label="Section name"
            className="h-full w-full border-0 bg-transparent px-1.5 text-[11px] font-medium text-current shadow-none focus-visible:ring-0"
            value={draft ?? name}
            onChange={(event) => setDraft(event.target.value)}
            onFocus={onFocus}
            onBlur={() => finish(draft, false)}
            onPointerDown={keepFromSection}
            onMouseDown={keepFromSection}
            onKeyDown={(event) => {
                if (event.key !== 'Enter' && event.key !== 'Escape') {
                    return;
                }
                event.preventDefault();
                finish(event.key === 'Enter' ? draft : null, true);
            }}
        />
    );
};
