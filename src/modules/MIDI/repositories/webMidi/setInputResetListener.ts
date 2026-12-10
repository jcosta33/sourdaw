import { inputResetListenerState } from './inputResetListenerState';

export function setInputResetListener(listener: () => void): () => void {
    inputResetListenerState.listener = listener;
    return () => {
        if (inputResetListenerState.listener === listener) {
            inputResetListenerState.listener = null;
        }
    };
}
