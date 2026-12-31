import { type ReactElement, type RefObject, useLayoutEffect, useRef } from 'react';

import { Button } from '#/components/ui/button';
import { logger } from '#/infra/logger/appLogger';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { type CellFocusTarget } from '../helpers/describeLoopSlotCell';

type LoopSlotUndoKeyProps = {
    slotId: string;
    label: string;
    /** Set when this key leaves the cell while it holds focus, so the cell can place focus again. */
    focusTargetRef: RefObject<CellFocusTarget | null>;
};

export const LoopSlotUndoKey = ({ slotId, label, focusTargetRef }: LoopSlotUndoKeyProps): ReactElement => {
    const keyRef = useRef<HTMLButtonElement>(null);
    const isKeyboardPressRef = useRef<boolean | null>(null);

    useLayoutEffect(() => {
        const key = keyRef.current;
        return () => {
            if (key !== null && document.activeElement === key) {
                // A key focused by script takes the next Space, so More is offered only to a keyboard user.
                const isHeldByKeyboard = isKeyboardPressRef.current ?? key.matches(':focus-visible');
                focusTargetRef.current = isHeldByKeyboard ? 'more' : 'cell';
            }
        };
    }, [focusTargetRef]);

    return (
        <Button
            ref={keyRef}
            variant="ghost"
            size="bar"
            className="absolute top-9 left-[146px] w-[37px] px-0 text-(--loop-cell-ink)"
            aria-label={label}
            onClick={(event) => {
                // A click made from the keyboard counts no pointer presses.
                isKeyboardPressRef.current = event.detail === 0;
                void executeUserAppAction(
                    { type: 'toggleLoopRecord', payload: { slotId, direction: 'undo' } },
                    { skipMacroRecording: true }
                ).catch((error: unknown) => logger.error(new Error('Loop Station Undo failed', { cause: error })));
            }}
            // Leaving the key forgets how it was pressed, so a later focus by keyboard is judged on its own.
            onBlur={() => {
                isKeyboardPressRef.current = null;
            }}
        >
            Undo
        </Button>
    );
};
