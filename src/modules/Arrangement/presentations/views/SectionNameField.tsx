import { type ReactElement, type SyntheticEvent, useEffect, useRef, useState } from 'react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { isFocusStillOn } from '#/components/useItemFocusRecovery';
import { cn } from '#/utils/Styles/cn';

export type NameFieldPlace = { left: number; width: number };

type SectionNameFieldProps = {
    name: string;
    /** Set when the section's box is too narrow for the field, which then stands over its neighbours. */
    widened: NameFieldPlace | null;
    onFocus: () => void;
    /**
     * `name` is null when the edit is cancelled. `focusStayed` when the focus had gone nowhere else: a
     * key ended the edit, or only the window lost the focus.
     */
    onDone: (name: string | null, focusStayed: boolean) => void;
};

/** A press in the field is never a drag or a long press, a double-click selects a word, and right-click opens its text menu. */
const keepFromSection = (event: SyntheticEvent): void => {
    event.stopPropagation();
};

export const SectionNameField = ({ name, widened, onFocus, onDone }: SectionNameFieldProps): ReactElement => {
    /** Null until typed in, so that an untouched field follows the name and writes nothing. */
    const [draft, setDraft] = useState<string | null>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    // A blur that follows Enter or Escape must not end the edit a second time.
    const doneRef = useRef(false);

    useEffect(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
    }, []);

    const finish = (value: string | null, focusStayed: boolean): void => {
        if (doneRef.current) {
            return;
        }
        doneRef.current = true;
        onDone(value, focusStayed);
    };

    return (
        <DawCompactInput
            ref={inputRef}
            size="micro"
            aria-label="Section name"
            className={cn(
                'h-full w-full border-0 bg-transparent px-1.5 text-[11px] font-medium text-current shadow-none focus-visible:ring-0',
                widened && 'absolute top-0 bg-surface-base'
            )}
            style={widened ?? undefined}
            dir="auto"
            value={draft ?? name}
            onChange={(event) => setDraft(event.target.value)}
            onFocus={onFocus}
            onBlur={(event) => finish(draft, isFocusStillOn(event.target))}
            onPointerDown={keepFromSection}
            onMouseDown={keepFromSection}
            onDoubleClick={keepFromSection}
            onContextMenu={keepFromSection}
            onKeyDown={(event) => {
                // While an input method composes, these keys are its own.
                if (event.nativeEvent.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) {
                    return;
                }
                event.preventDefault();
                finish(event.key === 'Enter' ? draft : null, true);
            }}
        />
    );
};
