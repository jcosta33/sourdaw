import { useSyncExternalStore } from 'react';

const subscribeToViewportWidth = (onStoreChange: () => void): (() => void) => {
    window.addEventListener('resize', onStoreChange);
    return () => {
        window.removeEventListener('resize', onStoreChange);
    };
};

const getViewportWidth = (): number => window.innerWidth;

export const useShellViewportWidth = (): number => useSyncExternalStore(subscribeToViewportWidth, getViewportWidth);
