import { type ReactElement, type RefObject, useLayoutEffect, useRef } from 'react';

import { Button } from '#/components/ui/button';
import { logger } from '#/infra/logger/appLogger';
import { executeUserAppAction } from '#/modules/Command/useCases';

type LoopSlotUndoKeyProps = {
    slotId: string;
    label: string;
    /** Set when this key leaves the cell while it holds focus, so the cell can place focus again. */
    focusLostRef: RefObject<boolean>;
};

export const LoopSlotUndoKey = ({ slotId, label, focusLostRef }: LoopSlotUndoKeyProps): ReactElement => {
    const keyRef = useRef<HTMLButtonElement>(null);

    useLayoutEffect(() => {
        const key = keyRef.current;
        return () => {
            if (key !== null && document.activeElement === key) {
                focusLostRef.current = true;
            }
        };
    }, [focusLostRef]);

    return (
        <Button
            ref={keyRef}
            variant="ghost"
            size="bar"
            className="absolute top-9 left-[146px] w-[37px] px-0 text-text-tertiary"
            aria-label={label}
            onClick={() => {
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
