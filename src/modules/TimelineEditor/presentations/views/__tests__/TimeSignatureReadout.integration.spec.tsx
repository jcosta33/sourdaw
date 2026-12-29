import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { transportStore } from '#/modules/Transport/stores';
import { defaultTransportState } from '#/modules/Transport/useCases';

import { TempoEditor } from '../TempoEditor';

// The suite stubs tooltips out; here they take focus and Escape as they do in the app.
vi.unmock('#/components/ui/tooltip');

const executeUserAppAction = vi.hoisted(() => vi.fn(() => Promise.resolve()));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction,
}));

const TRIGGER = 'Time signature: 4/4. Click to edit.';

/** A browser counts no presses on the click a key makes, and at least one on a pointer's. */
const BY_KEYBOARD = { detail: 0 };
const BY_MOUSE = { detail: 1 };

function openFields(by = BY_KEYBOARD): { trigger: HTMLElement; numerator: HTMLElement } {
    render(
        <TooltipProvider>
            <TempoEditor />
        </TooltipProvider>
    );
    const trigger = screen.getByRole('button', { name: TRIGGER });
    fireEvent.click(trigger, by);
    return {
        trigger,
        numerator: screen.getByLabelText('Time signature numerator'),
    };
}

async function expectClosedWithFocusOn(trigger: HTMLElement): Promise<void> {
    await waitFor(() => {
        expect(screen.queryByRole('dialog', { name: 'Time signature' })).not.toBeInTheDocument();
        expect(trigger).toHaveFocus();
    });
}

describe('time signature popover', () => {
    beforeEach(() => {
        executeUserAppAction.mockClear();
        transportStore.set({
            ...defaultTransportState,
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
        });
    });

    afterEach(() => {
        cleanup();
        transportStore.set(structuredClone(defaultTransportState));
    });

    it('focuses the numerator, commits once on Enter and returns focus to the readout', async () => {
        const { trigger, numerator } = openFields();
        expect(numerator).toHaveFocus();

        fireEvent.change(numerator, { target: { value: '7' } });
        fireEvent.keyDown(numerator, { key: 'Enter' });

        await expectClosedWithFocusOn(trigger);
        expect(executeUserAppAction).toHaveBeenCalledTimes(1);
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'setTimeSignature',
            payload: { numerator: 7, denominator: 4 },
        });
    });

    it('leaves focus off the readout after a mouse open, so that Space reaches the transport', async () => {
        const { trigger, numerator } = openFields(BY_MOUSE);

        fireEvent.change(numerator, { target: { value: '7' } });
        fireEvent.keyDown(numerator, { key: 'Enter' });

        await waitFor(() => {
            expect(screen.queryByRole('dialog', { name: 'Time signature' })).not.toBeInTheDocument();
        });
        expect(trigger).not.toHaveFocus();
        expect(executeUserAppAction).toHaveBeenCalledTimes(1);
    });

    it.each([
        { then: 'nothing more', pressesInside: false, returns: true },
        { then: 'a mouse press inside', pressesInside: true, returns: false },
    ])(
        'returns focus to the readout after a mouse open, a Tab and $then: $returns',
        async ({ pressesInside, returns }) => {
            const { trigger, numerator } = openFields(BY_MOUSE);

            fireEvent.keyDown(numerator, { key: 'Tab' });
            if (pressesInside) {
                fireEvent.pointerDown(numerator, { button: 0 });
            }
            fireEvent.keyDown(numerator, { key: 'Escape' });

            await waitFor(() => {
                expect(screen.queryByRole('dialog', { name: 'Time signature' })).not.toBeInTheDocument();
            });
            await waitFor(() => expect(document.activeElement === trigger).toBe(returns));
        }
    );

    it('draws no spinner over the numerator and leaves ArrowUp and ArrowDown to the field', () => {
        const { numerator } = openFields();

        expect(numerator).toHaveAttribute('type', 'number');
        expect(numerator).toHaveClass('[appearance:textfield]', '[&::-webkit-inner-spin-button]:appearance-none');
        // A prevented arrow key would stop the field stepping its own number.
        expect(fireEvent.keyDown(numerator, { key: 'ArrowUp' })).toBe(true);
        expect(fireEvent.keyDown(numerator, { key: 'ArrowDown' })).toBe(true);
    });

    it('opens with no tooltip from a focused readout and closes on one Escape', async () => {
        render(
            <TooltipProvider>
                <TempoEditor />
            </TooltipProvider>
        );
        const trigger = screen.getByRole('button', { name: TRIGGER });

        // The keyboard path: the readout's own tooltip is open while it has focus.
        act(() => trigger.focus());
        expect(screen.getByRole('tooltip')).toBeInTheDocument();
        fireEvent.click(trigger);

        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
        const numerator = screen.getByLabelText('Time signature numerator');
        fireEvent.change(numerator, { target: { value: '7' } });
        fireEvent.keyDown(numerator, { key: 'Escape' });

        await waitFor(() => {
            expect(screen.queryByRole('dialog', { name: 'Time signature' })).not.toBeInTheDocument();
        });
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it.each(['outside press', 'Enter', 'readout'])(
        'writes nothing when the signature changes elsewhere and the untouched popover is left by %s',
        async (way) => {
            const { trigger, numerator } = openFields();
            act(() => {
                transportStore.set({ ...defaultTransportState, timeSignatureNumerator: 7 });
            });

            if (way === 'Enter') {
                fireEvent.keyDown(numerator, { key: 'Enter' });
            }
            if (way === 'readout') {
                fireEvent.click(trigger);
            }
            await waitFor(() => {
                // The dismiss layer starts listening a task after it mounts, so press until it has.
                if (way === 'outside press') {
                    fireEvent.pointerDown(document.body, { button: 0 });
                    fireEvent.click(document.body);
                }
                expect(screen.queryByRole('dialog', { name: 'Time signature' })).not.toBeInTheDocument();
            });

            expect(executeUserAppAction).not.toHaveBeenCalled();
            expect(trigger).toHaveAccessibleName('Time signature: 7/4. Click to edit.');
        }
    );

    it('writes once and stays closed when the readout is pressed from the denominator', async () => {
        const { trigger } = openFields();
        const listen = vi.spyOn(document, 'addEventListener');
        const denominator = screen.getByLabelText('Time signature denominator');
        // The dismiss layer starts listening a task after it mounts.
        await waitFor(() => expect(listen).toHaveBeenCalledWith('pointerdown', expect.any(Function)));
        listen.mockRestore();

        fireEvent.change(denominator, { target: { value: '8' } });
        act(() => denominator.focus());
        // A real press: the button takes the focus between the mouse going down and the click.
        fireEvent.pointerDown(trigger, { button: 0 });
        fireEvent.mouseDown(trigger, { button: 0 });
        act(() => trigger.focus());
        fireEvent.click(trigger);

        expect(screen.queryByRole('dialog', { name: 'Time signature' })).not.toBeInTheDocument();
        expect(executeUserAppAction).toHaveBeenCalledTimes(1);
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'setTimeSignature',
            payload: { numerator: 4, denominator: 8 },
        });
    });

    it('commits once on Enter from the denominator and returns focus to the readout', async () => {
        const { trigger } = openFields();
        const denominator = screen.getByLabelText('Time signature denominator');

        act(() => denominator.focus());
        fireEvent.change(denominator, { target: { value: '8' } });
        fireEvent.keyDown(denominator, { key: 'Enter' });

        await expectClosedWithFocusOn(trigger);
        expect(executeUserAppAction).toHaveBeenCalledTimes(1);
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'setTimeSignature',
            payload: { numerator: 4, denominator: 8 },
        });
    });

    it.each(['numerator', 'denominator'])('ignores Enter and Escape while the %s is composing', (part) => {
        openFields();
        const field = screen.getByLabelText(`Time signature ${part}`);
        fireEvent.change(screen.getByLabelText('Time signature numerator'), { target: { value: '7' } });

        fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
        fireEvent.keyDown(field, { key: 'Escape', isComposing: true });

        expect(screen.getByRole('dialog', { name: 'Time signature' })).toBeInTheDocument();
        expect(screen.getByLabelText('Time signature numerator')).toHaveValue(7);
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('cancels on Escape without writing and returns focus to the readout', async () => {
        const { trigger, numerator } = openFields();

        fireEvent.change(numerator, { target: { value: '7' } });
        fireEvent.keyDown(numerator, { key: 'Escape' });

        await expectClosedWithFocusOn(trigger);
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('commits once when the readout is clicked to leave', async () => {
        const { trigger, numerator } = openFields();

        fireEvent.change(numerator, { target: { value: '3' } });
        fireEvent.click(trigger);

        await waitFor(() => {
            expect(screen.queryByRole('dialog', { name: 'Time signature' })).not.toBeInTheDocument();
        });
        expect(executeUserAppAction).toHaveBeenCalledTimes(1);
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'setTimeSignature',
            payload: { numerator: 3, denominator: 4 },
        });
    });

    it.each(['', '33'])('stays open on the numerator "%s" and still lets Escape out from outside', async (value) => {
        const { trigger, numerator } = openFields();

        fireEvent.change(numerator, { target: { value } });
        fireEvent.click(trigger);

        expect(screen.getByRole('dialog', { name: 'Time signature' })).toBeInTheDocument();
        fireEvent.keyDown(document.body, { key: 'Escape' });

        await waitFor(() => {
            expect(screen.queryByRole('dialog', { name: 'Time signature' })).not.toBeInTheDocument();
        });
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });
});
