import { type ReactElement, type RefObject, useLayoutEffect, useRef } from 'react';

import { Button } from '#/components/ui/button';
import { logger } from '#/infra/logger/appLogger';
import { executeUserAppAction } from '#/modules/Command/useCases';

/** How a key that left the cell with focus had last been pressed. */
export type UndoFocusLoss = 'keyboard' | 'pointer';

type LoopSlotUndoKeyProps = {
    slotId: string;
    label: string;
    /** Set when this key leaves the cell while it holds focus, so the cell can place focus again. */
    focusLossRef: RefObject<UndoFocusLoss | null>;
};

export const LoopSlotUndoKey = ({ slotId, label, focusLossRef }: LoopSlotUndoKeyProps): ReactElement => {
    const keyRef = useRef<HTMLButtonElement>(null);
    const isKeyboardPressRef = useRef(false);

    useLayoutEffect(() => {
        const key = keyRef.current;
        return () => {
            if (key !== null && document.activeElement === key) {
                focusLossRef.current = isKeyboardPressRef.current ? 'keyboard' : 'pointer';
            }
        };
    }, [focusLossRef]);

    return (
        <Button
            ref={keyRef}
            variant="ghost"
            size="bar"
            className="absolute top-9 left-[146px] w-[37px] px-0 text-text-tertiary"
            aria-label={label}
            onClick={(event) => {
                // A click made from the keyboard counts no pointer presses.
                isKeyboardPressRef.current = event.detail === 0;
                void executeUserAppAction(
                    { type: 'toggleLoopRecord', payload: { slotId, direction: 'undo' } },
                    { skipMacroRecording: true }
                ).catch((error: unknown) => logger.error(new Error('Loop Station Undo failed', { cause: error })));
            }}
        >
            Undo
        </Button>
    );
};
