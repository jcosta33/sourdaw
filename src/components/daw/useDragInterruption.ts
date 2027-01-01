import { useEffect, useLayoutEffect, useRef } from 'react';

export type UseDragInterruptionOptions = {
    onSettle: () => void;
    onSyncVisual: () => void;
};

export function useDragInterruption({ onSettle, onSyncVisual }: UseDragInterruptionOptions): void {
    const settleRef = useRef<() => void>(() => {});
    const syncVisualRef = useRef<() => void>(() => {});

    useLayoutEffect(() => {
        settleRef.current = onSettle;
        syncVisualRef.current = onSyncVisual;
    });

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
    }, []);
}
