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

function openFields(): { trigger: HTMLElement; numerator: HTMLElement } {
    render(
        <TooltipProvider>
            <TempoEditor />
        </TooltipProvider>
    );
    const trigger = screen.getByRole('button', { name: TRIGGER });
    fireEvent.click(trigger);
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
        fireEvent.keyDown(screen.getByLabelText('Time signature numerator'), { key: 'Escape' });

        await waitFor(() => {
            expect(screen.queryByRole('dialog', { name: 'Time signature' })).not.toBeInTheDocument();
        });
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
    });

    it('stays open on an invalid numerator and still lets Escape out from outside', async () => {
        const { trigger, numerator } = openFields();

        fireEvent.change(numerator, { target: { value: '' } });
        fireEvent.click(trigger);

        expect(screen.getByRole('dialog', { name: 'Time signature' })).toBeInTheDocument();
        fireEvent.keyDown(document.body, { key: 'Escape' });

        await waitFor(() => {
            expect(screen.queryByRole('dialog', { name: 'Time signature' })).not.toBeInTheDocument();
        });
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });
});
