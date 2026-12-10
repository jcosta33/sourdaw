import { inputResetListenerState } from './inputResetListenerState';

/** The input was reset, unplugged or torn down: tell the registered listener. */
export function notifyInputReset(): void {
    inputResetListenerState.listener?.();
}
