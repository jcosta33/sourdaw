import { type ReactElement, type SyntheticEvent, useEffect, useRef, useState } from 'react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';

type RulerMarkerNameFieldProps = {
    name: string;
    left: number;
    /** `name` is null when the edit is cancelled; `returnFocus` when a key ended it. */
    onDone: (name: string | null, returnFocus: boolean) => void;
};

/** A press or double press in the field is never a ruler gesture. */
const keepFromRuler = (event: SyntheticEvent): void => {
    event.stopPropagation();
};

export const RulerMarkerNameField = ({ name, left, onDone }: RulerMarkerNameFieldProps): ReactElement => {
    const [draft, setDraft] = useState(name);
    const inputRef = useRef<HTMLInputElement>(null);
    // The blur that follows Enter or Escape must not end the edit a second time.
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
            aria-label="Marker name"
            className="pointer-events-auto absolute top-1 z-10 h-[18px] w-36 bg-surface-base px-1 text-[11px]"
            style={{ left }}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={() => finish(draft, false)}
            onPointerDown={keepFromRuler}
            onMouseDown={keepFromRuler}
            onDoubleClick={keepFromRuler}
            onContextMenu={keepFromRuler}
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
