import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DeviceKnob } from '#/components/daw/DeviceKnob';
import { TooltipProvider } from '#/components/ui/tooltip';

import { DeviceControlReason } from '../DeviceControlReason';

// The shared setup stubs the tooltip out; these cases observe the real one.
vi.unmock('#/components/ui/tooltip');

const REASON = 'Knee does not apply in this mode. Choose another mode to use it.';

function renderKnob(reason: string | null, onChange = vi.fn()) {
    const knob = (current: string | null) => (
        <DeviceControlReason reason={current}>
            {(reasonId) => (
                <DeviceKnob
                    size="panel-lg"
                    name="Knee"
                    valueText="+6.0 dB"
                    value={6}
                    min={0}
                    max={30}
                    step={0.5}
                    disabled={current !== null}
                    aria-describedby={reasonId}
                    onChange={onChange}
                />
            )}
        </DeviceControlReason>
    );
    const view = render(knob(reason), { wrapper: TooltipProvider });

    return { onChange, rerender: (next: string | null) => view.rerender(knob(next)) };
}

describe('DeviceControlReason', () => {
    it('describes the dimmed knob with its reason', () => {
        renderKnob(REASON);

        const knee = screen.getByRole('slider', { name: 'Knee' });
        expect(knee).toHaveAccessibleDescription(REASON);
        expect(knee).not.toHaveAttribute('title');
    });

    it('shows the reason on keyboard focus without saying it twice', async () => {
        renderKnob(REASON);
        const knee = screen.getByRole('slider', { name: 'Knee' });
        expect(screen.queryByRole('tooltip')).toBeNull();

        fireEvent.focus(knee);

        expect(await screen.findByRole('tooltip')).toHaveTextContent(REASON);
        expect(knee).toHaveAccessibleDescription(REASON);
        expect(knee.parentElement?.closest('[aria-describedby]')).toBeNull();
    });

    it('shows the reason on hover', async () => {
        renderKnob(REASON);

        fireEvent.pointerMove(screen.getByRole('slider', { name: 'Knee' }), { pointerType: 'mouse' });

        expect(await screen.findByRole('tooltip', undefined, { timeout: 2000 })).toHaveTextContent(REASON);
    });

    /** The events a browser sends for a tap, in its order. */
    function tap(target: Element): void {
        const finger = { pointerType: 'touch', pointerId: 1 };
        fireEvent.pointerDown(target, finger);
        fireEvent.pointerUp(target, finger);
        fireEvent.pointerLeave(target, finger);
        fireEvent.mouseDown(target);
        fireEvent.focus(target);
        fireEvent.mouseUp(target);
        fireEvent.click(target);
    }

    it('opens on a tap and closes on a tap elsewhere, leaving the description as it was', async () => {
        renderKnob(REASON);
        const knee = screen.getByRole('slider', { name: 'Knee' });

        tap(knee);

        expect(await screen.findByRole('tooltip')).toHaveTextContent(REASON);
        expect(knee).toHaveAccessibleDescription(REASON);
        // The layer that closes it starts listening a task after it opens.
        await new Promise((resolve) => setTimeout(resolve, 0));
        tap(document.body);

        await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
    });

    /** A tap that moves no focus: on the printed name, or on the knob that already has it. */
    function tapWithoutFocus(target: Element): void {
        const finger = { pointerType: 'touch', pointerId: 1 };
        fireEvent.pointerDown(target, finger);
        fireEvent.pointerUp(target, finger);
        fireEvent.pointerLeave(target, finger);
        fireEvent.mouseDown(target);
        fireEvent.mouseUp(target);
        fireEvent.click(target);
    }

    it('opens on a tap of the printed name, which gives nothing the focus', async () => {
        renderKnob(REASON);

        tapWithoutFocus(screen.getByText('Knee'));

        expect(await screen.findByRole('tooltip')).toHaveTextContent(REASON);
    });

    it('is open after a second tap on the knob that already has the focus', async () => {
        renderKnob(REASON);
        const knee = screen.getByRole('slider', { name: 'Knee' });
        tap(knee);
        await screen.findByRole('tooltip');
        // The layer that closes it on a press starts listening a task after it opens.
        await new Promise((resolve) => setTimeout(resolve, 0));

        tapWithoutFocus(knee);

        expect(await screen.findByRole('tooltip')).toHaveTextContent(REASON);
    });

    it('stays closed for a mouse click', async () => {
        renderKnob(REASON);
        const knee = screen.getByRole('slider', { name: 'Knee' });

        fireEvent.pointerDown(knee, { pointerType: 'mouse' });
        fireEvent.pointerUp(knee, { pointerType: 'mouse' });
        fireEvent.focus(knee);
        fireEvent.click(knee);

        await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
    });

    it('keeps the dimmed knob focusable and ignores changes to it', () => {
        const { onChange } = renderKnob(REASON);
        const knee = screen.getByRole('slider', { name: 'Knee' });

        knee.focus();
        fireEvent.keyDown(knee, { key: 'ArrowUp' });

        expect(knee).toHaveFocus();
        expect(knee).toHaveAttribute('aria-disabled', 'true');
        expect(onChange).not.toHaveBeenCalled();
    });

    it('keeps the same knob, with no description, once it is live', () => {
        const { rerender, onChange } = renderKnob(REASON);
        const knee = screen.getByRole('slider', { name: 'Knee' });

        rerender(null);

        expect(screen.getByRole('slider', { name: 'Knee' })).toBe(knee);
        expect(knee).not.toHaveAttribute('aria-describedby');
        fireEvent.keyDown(knee, { key: 'ArrowUp' });
        expect(onChange).toHaveBeenCalledWith(6.5, false);
    });

    it('describes a knob that is dimmed but can still be set', () => {
        const onChange = vi.fn();
        render(
            <DeviceControlReason reason={REASON}>
                {(reasonId) => (
                    <DeviceKnob
                        size="panel-lg"
                        name="Knee"
                        valueText="+6.0 dB"
                        value={6}
                        min={0}
                        max={30}
                        step={0.5}
                        dimmed
                        aria-describedby={reasonId}
                        onChange={onChange}
                    />
                )}
            </DeviceControlReason>,
            { wrapper: TooltipProvider }
        );
        const knee = screen.getByRole('slider', { name: 'Knee' });

        expect(knee).toHaveAccessibleDescription(REASON);
        expect(knee).not.toHaveAttribute('aria-disabled');
        fireEvent.keyDown(knee, { key: 'ArrowUp' });
        expect(onChange).toHaveBeenCalledWith(6.5, false);
    });
});
