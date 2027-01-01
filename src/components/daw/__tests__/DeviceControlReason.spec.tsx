import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
    // Fake timeouts that still pass with real time, so the queries' own waiting keeps working.
    beforeEach(() => {
        vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] });
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    /** The layer that closes it on a press or Escape starts listening a task after it opens. */
    const nextTask = () => act(() => vi.advanceTimersByTimeAsync(0));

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
        await nextTask();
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
        await nextTask();

        tapWithoutFocus(knee);

        expect(await screen.findByRole('tooltip')).toHaveTextContent(REASON);
    });

    /** The events a browser sends for a mouse press, in its order. */
    function press(target: Element): void {
        const mouse = { pointerType: 'mouse', pointerId: 1 };
        fireEvent.pointerDown(target, mouse);
        fireEvent.mouseDown(target);
        fireEvent.focus(target);
        fireEvent.pointerUp(target, mouse);
        fireEvent.mouseUp(target);
        fireEvent.click(target);
    }

    it('opens on a mouse press of the refused knob', async () => {
        renderKnob(REASON);

        press(screen.getByRole('slider', { name: 'Knee' }));
        await nextTask();

        expect(screen.getByRole('tooltip')).toHaveTextContent(REASON);
    });

    it('stays open for a mouse press on the refused knob it is already showing for', async () => {
        renderKnob(REASON);
        const knee = screen.getByRole('slider', { name: 'Knee' });
        fireEvent.focus(knee);
        await screen.findByRole('tooltip');
        await nextTask();

        press(knee);
        await nextTask();

        expect(screen.getByRole('tooltip')).toHaveTextContent(REASON);
    });

    // A browser turns Enter and the release of Space into a click on a native button. jsdom does not, so these
    // cases send both the key events and that click.
    const KEY_PRESSES = [
        [
            'Enter',
            (target: Element) => {
                fireEvent.keyDown(target, { key: 'Enter' });
                fireEvent.click(target);
            },
        ],
        [
            'Space',
            (target: Element) => {
                fireEvent.keyDown(target, { key: ' ' });
                fireEvent.keyUp(target, { key: ' ' });
                fireEvent.click(target);
            },
        ],
    ] as const;

    it.each(KEY_PRESSES)('stays open for %s on a refused key', async (_name, pressKey) => {
        render(
            <DeviceControlReason reason={REASON}>
                {(reasonId) => (
                    <button type="button" aria-disabled="true" aria-describedby={reasonId}>
                        Next
                    </button>
                )}
            </DeviceControlReason>,
            { wrapper: TooltipProvider }
        );
        const key = screen.getByRole('button', { name: 'Next' });
        fireEvent.focus(key);
        await screen.findByRole('tooltip');
        await nextTask();

        pressKey(key);
        await nextTask();

        expect(screen.getByRole('tooltip')).toHaveTextContent(REASON);
    });

    it.each(KEY_PRESSES)('opens again on %s after Escape on the refused knob', async (_name, pressKey) => {
        renderKnob(REASON);
        const knee = screen.getByRole('slider', { name: 'Knee' });
        fireEvent.focus(knee);
        await screen.findByRole('tooltip');
        await nextTask();
        fireEvent.keyDown(knee, { key: 'Escape' });
        await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());

        pressKey(knee);

        expect(await screen.findByRole('tooltip')).toHaveTextContent(REASON);
    });

    it('stays open for a press on a natively disabled control, which gets no click', async () => {
        render(
            <DeviceControlReason reason={REASON}>
                {(reasonId) => (
                    <button type="button" disabled aria-describedby={reasonId}>
                        Next
                    </button>
                )}
            </DeviceControlReason>,
            { wrapper: TooltipProvider }
        );
        const key = screen.getByRole('button', { name: 'Next' });
        const mouse = { pointerType: 'mouse', pointerId: 1 };

        fireEvent.pointerDown(key, mouse);
        fireEvent.pointerUp(key, mouse);
        await nextTask();

        expect(screen.getByRole('tooltip')).toHaveTextContent(REASON);
    });

    it('closes for a mouse press on a knob that is dimmed but can still be set', async () => {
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
                        onChange={() => {}}
                    />
                )}
            </DeviceControlReason>,
            { wrapper: TooltipProvider }
        );
        const knee = screen.getByRole('slider', { name: 'Knee' });
        fireEvent.focus(knee);
        await screen.findByRole('tooltip');
        await nextTask();

        press(knee);

        await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
    });

    it('lets a tap tick a dimmed checkbox that can still be set', async () => {
        render(
            <DeviceControlReason reason={REASON}>
                {(reasonId) => <input type="checkbox" aria-label="Link" aria-describedby={reasonId} />}
            </DeviceControlReason>,
            { wrapper: TooltipProvider }
        );
        const link = screen.getByRole('checkbox', { name: 'Link' });

        tap(link);

        expect(link).toBeChecked();
        expect(await screen.findByRole('tooltip')).toHaveTextContent(REASON);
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
        fireEvent.keyUp(knee, { key: 'ArrowUp' });
        expect(onChange).toHaveBeenCalledWith(6.5, false);
    });

    const hover = async (target: Element) => {
        fireEvent.pointerMove(target, { pointerType: 'mouse' });
        await act(() => vi.advanceTimersByTimeAsync(500));
    };
    const moveAway = (target: Element) => fireEvent.pointerLeave(target, { pointerType: 'mouse' });

    it('shows no reason for a hover that ended while the knob was live', async () => {
        const { rerender } = renderKnob(null);
        const knee = screen.getByRole('slider', { name: 'Knee' });
        await hover(knee);
        moveAway(knee);

        rerender(REASON);
        await act(() => vi.advanceTimersByTimeAsync(500));

        expect(screen.queryByRole('tooltip')).toBeNull();
    });

    it('stays closed after its reason went away while it was shown', async () => {
        const { rerender } = renderKnob(REASON);
        const knee = screen.getByRole('slider', { name: 'Knee' });
        await hover(knee);
        expect(screen.getByRole('tooltip')).toHaveTextContent(REASON);
        rerender(null);
        moveAway(knee);

        rerender(REASON);
        await act(() => vi.advanceTimersByTimeAsync(500));

        expect(screen.queryByRole('tooltip')).toBeNull();
    });

    it('shows the reason when a knob is dimmed under a resting pointer', async () => {
        const { rerender } = renderKnob(null);
        const knee = screen.getByRole('slider', { name: 'Knee' });
        await hover(knee);

        rerender(REASON);
        await act(() => vi.advanceTimersByTimeAsync(500));

        expect(screen.getByRole('tooltip')).toHaveTextContent(REASON);
    });

    it('shows the reason when a knob is dimmed while it has the focus', async () => {
        const { rerender } = renderKnob(null);
        const knee = screen.getByRole('slider', { name: 'Knee' });
        fireEvent.focus(knee);

        rerender(REASON);
        await act(() => vi.advanceTimersByTimeAsync(500));

        expect(screen.getByRole('tooltip')).toHaveTextContent(REASON);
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
        fireEvent.keyUp(knee, { key: 'ArrowUp' });
        expect(onChange).toHaveBeenCalledWith(6.5, false);
    });

    // A browser scrolls a control into view as it focuses it, and sends the scroll event with the next frame.
    describe('around the scroll that focusing causes', () => {
        const frames = new Map<number, FrameRequestCallback>();
        let nextFrameId = 0;

        beforeEach(() => {
            frames.clear();
            nextFrameId = 0;
            vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
                const id = ++nextFrameId;
                frames.set(id, callback);
                return id;
            });
            vi.stubGlobal('cancelAnimationFrame', (id: number) => {
                frames.delete(id);
            });
        });

        afterEach(() => {
            vi.unstubAllGlobals();
        });

        async function nextFrame(): Promise<void> {
            await act(async () => {
                const scheduled = [...frames.values()];
                frames.clear();
                for (const callback of scheduled) {
                    callback(performance.now());
                }
            });
        }

        function focusKnobInPanel({ isRefused = true } = {}) {
            render(
                <div data-testid="panel">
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
                                disabled={isRefused}
                                aria-describedby={reasonId}
                                onChange={() => {}}
                            />
                        )}
                    </DeviceControlReason>
                </div>,
                { wrapper: TooltipProvider }
            );
            const knee = screen.getByRole('slider', { name: 'Knee' });

            act(() => knee.focus());
            expect(screen.getByRole('tooltip')).toHaveTextContent(REASON);

            return { knee, scrollPanel: () => fireEvent.scroll(screen.getByTestId('panel')) };
        }

        it('keeps the reason through a scroll before the next frame', () => {
            const { scrollPanel } = focusKnobInPanel();

            scrollPanel();

            expect(screen.getByRole('tooltip')).toHaveTextContent(REASON);
        });

        it('closes on a scroll after that frame', async () => {
            const { scrollPanel } = focusKnobInPanel();
            await nextFrame();

            scrollPanel();

            expect(screen.queryByRole('tooltip')).toBeNull();
        });

        it('closes on blur before that frame', () => {
            const { knee } = focusKnobInPanel();

            act(() => knee.blur());

            expect(screen.queryByRole('tooltip')).toBeNull();
        });

        it('closes on Escape before that frame', () => {
            const { knee } = focusKnobInPanel();

            fireEvent.keyDown(knee, { key: 'Escape' });

            expect(screen.queryByRole('tooltip')).toBeNull();
        });

        it('closes on a press before that frame of a knob that can still be set', () => {
            const { knee } = focusKnobInPanel({ isRefused: false });

            press(knee);

            expect(screen.queryByRole('tooltip')).toBeNull();
        });
    });
});
