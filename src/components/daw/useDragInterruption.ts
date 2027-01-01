import { type RefObject, useEffect } from 'react';

export type UseDragInterruptionOptions = {
    settleRef: RefObject<() => void>;
    syncVisualRef: RefObject<() => void>;
};

export function useDragInterruption({ settleRef, syncVisualRef }: UseDragInterruptionOptions): void {
    useEffect(() => {
        const handleWindowBlur = (): void => {
            settleRef.current();
            syncVisualRef.current();
        };
        const handleVisibilityChange = (): void => {
            if (document.visibilityState === 'hidden') {
                settleRef.current();
                syncVisualRef.current();
            }
        };

        window.addEventListener('blur', handleWindowBlur);
        document.addEventListener('visibilitychange', handleVisibilityChange);
        return () => {
            settleRef.current();
            window.removeEventListener('blur', handleWindowBlur);
            document.removeEventListener('visibilitychange', handleVisibilityChange);
        };
    }, [settleRef, syncVisualRef]);
}
