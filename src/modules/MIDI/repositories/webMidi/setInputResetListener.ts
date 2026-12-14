import { inputResetListenerState } from './inputResetListenerState';

/**
 * Register the listener told when the live input is reset, replacing any
 * earlier one, and answer the disposer that removes it. A stale disposer
 * removes nothing once a later listener holds the slot.
 */
export function setInputResetListener(listener: () => void): () => void {
    inputResetListenerState.listener = listener;
    return () => {
        if (inputResetListenerState.listener === listener) {
            inputResetListenerState.listener = null;
        }
    };
}
