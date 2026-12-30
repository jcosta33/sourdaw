import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getSequencerPlaybackState } from '../../../useCases/getSequencerPlaybackState';
import { FillHoldButton } from '../toaster/FillHoldButton';

const { setWorkletFillActive, getControls } = vi.hoisted(() => ({
    setWorkletFillActive: vi.fn(),
    getControls: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({ getToasterDeviceControls: getControls }));

function pointerEvent(type: string, pointerId: number): MouseEvent {
    const event = new MouseEvent(type, { bubbles: true, button: 0 });
    Object.defineProperty(event, 'pointerId', { value: pointerId });
    return event;
}

describe('FillHoldButton', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        getControls.mockReturnValue({ setFillActive: setWorkletFillActive });
    });

    it('holds fill for this device until pointer release or cancellation', () => {
        render(<FillHoldButton deviceId="toast-a" />);
        const button = screen.getByRole('button', { name: 'Hold Fill' });
        button.setPointerCapture = vi.fn();

        fireEvent(button, pointerEvent('pointerdown', 4));
        expect(button).toHaveAttribute('aria-pressed', 'true');
        expect(getControls).toHaveBeenCalledWith('toast-a');
        expect(getSequencerPlaybackState('toast-a').fillActive).toBe(true);
        expect(getSequencerPlaybackState('toast-b').fillActive).toBe(false);

        fireEvent(button, pointerEvent('pointerup', 4));
        expect(button).toHaveAttribute('aria-pressed', 'false');
        fireEvent(button, pointerEvent('pointerdown', 5));
        fireEvent(button, pointerEvent('pointercancel', 5));
        expect(setWorkletFillActive.mock.calls).toEqual([[true], [false], [true], [false]]);
    });

    it('releases keyboard holds on keyup, focus loss and unmount', () => {
        const { unmount } = render(<FillHoldButton deviceId="toast-keys" />);
        const button = screen.getByRole('button', { name: 'Hold Fill' });

        fireEvent.keyDown(button, { key: ' ' });
        fireEvent.keyDown(button, { key: ' ', repeat: true });
        fireEvent.keyUp(button, { key: ' ' });
        fireEvent.keyDown(button, { key: 'Enter' });
        fireEvent.blur(button);
        fireEvent.keyDown(button, { key: 'Enter' });
        unmount();

        expect(setWorkletFillActive.mock.calls).toEqual([[true], [false], [true], [false], [true], [false]]);
        expect(getSequencerPlaybackState('toast-keys').fillActive).toBe(false);
    });

    it('releases a held fill when the window loses focus', () => {
        render(<FillHoldButton deviceId="toast-window" />);
        const button = screen.getByRole('button', { name: 'Hold Fill' });
        fireEvent.keyDown(button, { key: 'Enter' });
        fireEvent(window, new Event('blur'));

        expect(button).toHaveAttribute('aria-pressed', 'false');
        expect(setWorkletFillActive.mock.calls).toEqual([[true], [false]]);
    });
});
