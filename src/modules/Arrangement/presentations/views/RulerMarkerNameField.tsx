import { type ReactElement, type SyntheticEvent, useEffect, useRef, useState } from 'react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { isFocusStillOn } from '#/components/useItemFocusRecovery';

type RulerMarkerNameFieldProps = {
    name: string;
    left: number;
    onFocus: () => void;
    /**
     * `name` is null when the edit is cancelled. `focusStayed` when the focus had gone nowhere else: a
     * key ended the edit, or only the window lost the focus.
     */
    onDone: (name: string | null, focusStayed: boolean) => void;
};

/** A press or double press in the field is never a ruler gesture. */
const keepFromRuler = (event: SyntheticEvent): void => {
    event.stopPropagation();
};

export const RulerMarkerNameField = ({ name, left, onFocus, onDone }: RulerMarkerNameFieldProps): ReactElement => {
    /** Null until typed in, so that an untouched field follows the name and writes nothing. */
    const [draft, setDraft] = useState<string | null>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    // The blur that follows Enter or Escape must not end the edit a second time.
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
            aria-label="Marker name"
            className="pointer-events-auto absolute top-1 z-10 h-[18px] w-36 bg-surface-base px-1 text-[11px]"
            style={{ left }}
            dir="auto"
            value={draft ?? name}
            onChange={(event) => setDraft(event.target.value)}
            onFocus={onFocus}
            onBlur={(event) => finish(draft, isFocusStillOn(event.target))}
            onPointerDown={keepFromRuler}
            onMouseDown={keepFromRuler}
            onDoubleClick={keepFromRuler}
            onContextMenu={keepFromRuler}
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
