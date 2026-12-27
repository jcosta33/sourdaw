import { afterEach, describe, expect, it, vi } from 'vitest';

import { notifyInputReset } from '../notifyInputReset';
import { resetChannelControllerState } from '../resetChannelControllerState';
import { resetInputDeviceControllerState } from '../resetInputDeviceControllerState';
import { setInputResetListener } from '../setInputResetListener';

describe('the input reset listener', () => {
    let dispose: (() => void) | null = null;

    afterEach(() => {
        dispose?.();
        dispose = null;
    });

    it('tells the listener when the input device state is reset', () => {
        const listener = vi.fn();
        dispose = setInputResetListener(listener);

        resetInputDeviceControllerState();

        expect(listener).toHaveBeenCalledTimes(1);
    });

    it('stays silent for a transport reset, which keeps the pedals and the wheel', () => {
        const listener = vi.fn();
        dispose = setInputResetListener(listener);

        resetChannelControllerState();

        expect(listener).not.toHaveBeenCalled();
    });

    it('stops telling a listener that was disposed', () => {
        const listener = vi.fn();
        setInputResetListener(listener)();

        notifyInputReset();

        expect(listener).not.toHaveBeenCalled();
    });

    it('lets a later listener replace the first and keeps a stale disposer from removing it', () => {
        const first = vi.fn();
        const second = vi.fn();
        const disposeFirst = setInputResetListener(first);
        dispose = setInputResetListener(second);

        disposeFirst();
        notifyInputReset();

        expect(first).not.toHaveBeenCalled();
        expect(second).toHaveBeenCalledTimes(1);
    });

    it('does nothing when no listener is registered', () => {
        expect(() => notifyInputReset()).not.toThrow();
    });
});
