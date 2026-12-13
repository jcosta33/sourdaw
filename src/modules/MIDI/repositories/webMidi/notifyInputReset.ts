import { inputResetListenerState } from './inputResetListenerState';

/** Tell the registered listener, if any, that the live input was reset. */
export function notifyInputReset(): void {
    inputResetListenerState.listener?.();
}
