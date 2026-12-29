import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { defaultTransportState } from '#/modules/Transport/useCases';

import { TempoEditor } from '../TempoEditor';

// The suite stubs tooltips out; here they take focus and Escape as they do in the app.
vi.unmock('#/components/ui/tooltip');

const executeUserAppAction = vi.hoisted(() => vi.fn(() => Promise.resolve()));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction,
}));

const ROW = '140 BPM at beat 4. Click to edit.';
const EDIT = 'Edit tempo at beat 4';

/** A browser counts no presses on the click a key makes, and at least one on a pointer's. */
const BY_KEYBOARD = { detail: 0 };
const BY_MOUSE = { detail: 1 };

function openTempo(by = BY_KEYBOARD): HTMLElement {
    render(
        <TooltipProvider>
            <TempoEditor />
        </TooltipProvider>
    );
    const trigger = screen.getByTestId('transport-tempo');
    fireEvent.click(trigger, by);
    return trigger;
}

function popover(): HTMLElement | null {
    return screen.queryByRole('dialog', { name: 'Tempo' });
}

function openEdit(value: string): HTMLElement {
    fireEvent.click(screen.getByRole('button', { name: ROW }));
    const edit = screen.getByRole('spinbutton', { name: EDIT });
    fireEvent.change(edit, { target: { value } });
    return edit;
}

/** A popover answers an outside press on its click. */
function press(target: HTMLElement): void {
    fireEvent.pointerDown(target, { button: 0 });
    fireEvent.click(target);
}

/** The dismiss layer starts listening a task after it mounts, so press until it has. */
async function pressOutsideUntilClosed(): Promise<void> {
    await waitFor(() => {
        press(document.body);
        expect(popover()).not.toBeInTheDocument();
    });
}

async function reopenAfterOutsidePress(trigger: HTMLElement): Promise<void> {
    await pressOutsideUntilClosed();
    fireEvent.click(trigger);
}

async function reopenAfterReadoutClose(trigger: HTMLElement): Promise<void> {
    fireEvent.click(trigger);
    await waitFor(() => {
        expect(popover()).not.toBeInTheDocument();
    });
    fireEvent.click(trigger);
}

/** A key press is over at once; the promise gives it the shape of the other ways of leaving. */
function pressEnter(_trigger: HTMLElement, edit: HTMLElement): Promise<void> {
    fireEvent.keyDown(edit, { key: 'Enter' });
    return Promise.resolve();
}

function expectOneUpdate(tempo: number): void {
    expect(executeUserAppAction).toHaveBeenCalledTimes(1);
    expect(executeUserAppAction).toHaveBeenCalledWith({
        type: 'editTempoMap',
        payload: { edit: { type: 'update', id: 'c1', tempo } },
    });
}

function expectNoOpenEditAfterReopening(trigger: HTMLElement): void {
    fireEvent.click(trigger);
    expect(popover()).toBeInTheDocument();
    expect(screen.queryByRole('spinbutton', { name: EDIT })).not.toBeInTheDocument();
}

function removeButton(beat: number): HTMLElement {
    return screen.getByRole('button', { name: `Remove tempo change at beat ${beat}` });
}

describe('Tempo popover dismissal', () => {
    beforeEach(() => {
        executeUserAppAction.mockClear();
        transportStore.set({ ...defaultTransportState, tempo: 120 });
        tempoMapStore.set({
            changes: [{ id: 'c1', beat: 4, tempo: 140, curve: 'instant' }],
        });
    });

    afterEach(() => {
        cleanup();
        tempoMapStore.set({ changes: [] });
        transportStore.set(structuredClone(defaultTransportState));
    });

    it('opens with no tooltip, the field one Tab away, and closes on one Escape', async () => {
        const trigger = openTempo();
        const surface = popover();

        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
        expect(surface).toHaveFocus();
        expect(surface?.querySelector('button, input, select, [tabindex="0"]')).toBe(
            screen.getByRole('spinbutton', { name: 'Tempo BPM' })
        );

        // Taken by the popover: the shortcut layer leaves a prevented key alone, so nothing else is dismissed.
        expect(fireEvent.keyDown(surface ?? document.body, { key: 'Escape' })).toBe(false);

        await waitFor(() => {
            expect(popover()).not.toBeInTheDocument();
            expect(trigger).toHaveFocus();
        });
    });

    it('draws no spinner over the tempo-map numbers and leaves them the arrow keys', () => {
        openTempo();
        const fields = [
            screen.getByRole('spinbutton', { name: 'New tempo change beat' }),
            screen.getByRole('spinbutton', { name: 'New tempo change BPM' }),
            openEdit('132.45'),
        ];

        for (const field of fields) {
            expect(field).toHaveAttribute('type', 'number');
            expect(field).toHaveClass('[appearance:textfield]', '[&::-webkit-inner-spin-button]:appearance-none');
            // A prevented arrow key would stop the field stepping its own number.
            expect(fireEvent.keyDown(field, { key: 'ArrowUp' })).toBe(true);
            expect(fireEvent.keyDown(field, { key: 'ArrowDown' })).toBe(true);
        }
    });

    it('carries the focus outline class on the surface that opening focuses', () => {
        openTempo();

        expect(popover()).toHaveClass('daw-sheet-focus');
    });

    it('cancels an open tempo-change edit on the first Escape and closes on the second', async () => {
        const trigger = openTempo();
        const edit = openEdit('150');

        fireEvent.keyDown(edit, { key: 'Escape' });

        expect(screen.queryByRole('spinbutton', { name: EDIT })).not.toBeInTheDocument();
        expect(popover()).toBeInTheDocument();
        await waitFor(() => {
            expect(screen.getByRole('button', { name: ROW })).toHaveFocus();
        });

        fireEvent.keyDown(screen.getByRole('button', { name: 'Add tempo change' }), { key: 'Escape' });

        await waitFor(() => {
            expect(popover()).not.toBeInTheDocument();
            expect(trigger).toHaveFocus();
        });
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('returns focus to the row after Enter commits its edit', async () => {
        openTempo();
        const edit = openEdit('150');

        fireEvent.keyDown(edit, { key: 'Enter' });

        await waitFor(() => {
            expect(screen.getByRole('button', { name: ROW })).toHaveFocus();
        });
        expectOneUpdate(150);
    });

    it.each([
        { removed: 4, neighbour: 8 },
        { removed: 8, neighbour: 4 },
    ])(
        'moves focus to the row at beat $neighbour when the row at beat $removed is removed',
        ({ removed, neighbour }) => {
            tempoMapStore.set({
                changes: [
                    { id: 'c1', beat: 4, tempo: 140, curve: 'instant' },
                    { id: 'c2', beat: 8, tempo: 150, curve: 'instant' },
                ],
            });
            openTempo();

            fireEvent.click(removeButton(removed));

            expect(removeButton(neighbour)).toHaveFocus();
        }
    );

    it('moves focus to the add row when the only row is removed', () => {
        openTempo();

        fireEvent.click(removeButton(4));

        expect(screen.getByRole('spinbutton', { name: 'New tempo change beat' })).toHaveFocus();
    });

    it('stays open for a pointer inside it and closes for one outside', async () => {
        const listen = vi.spyOn(document, 'addEventListener');
        openTempo();
        const inside = screen.getByRole('region', { name: 'Tempo map editor' });
        await waitFor(() => expect(listen).toHaveBeenCalledWith('pointerdown', expect.any(Function)));
        listen.mockRestore();

        await act(async () => {
            press(inside);
        });
        expect(popover()).toBeInTheDocument();

        press(document.body);
        await waitFor(() => expect(popover()).not.toBeInTheDocument());
    });

    it('leaves focus off the readout after a mouse open, so that Space reaches the transport', async () => {
        const trigger = openTempo(BY_MOUSE);

        fireEvent.keyDown(screen.getByRole('spinbutton', { name: 'Tempo BPM' }), { key: 'ArrowUp' });
        fireEvent.keyDown(popover() ?? document.body, { key: 'Escape' });

        await waitFor(() => {
            expect(popover()).not.toBeInTheDocument();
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
            const trigger = openTempo(BY_MOUSE);
            const field = screen.getByRole('spinbutton', { name: 'Tempo BPM' });

            fireEvent.keyDown(popover() ?? document.body, { key: 'Tab' });
            if (pressesInside) {
                fireEvent.pointerDown(field, { button: 0 });
            }
            fireEvent.keyDown(field, { key: 'Escape' });

            await waitFor(() => {
                expect(popover()).not.toBeInTheDocument();
            });
            await waitFor(() => expect(document.activeElement === trigger).toBe(returns));
        }
    );

    it('writes an open edit once when a press outside closes over the field', async () => {
        const trigger = openTempo();
        openEdit('150');

        await pressOutsideUntilClosed();

        expectOneUpdate(150);
        expectNoOpenEditAfterReopening(trigger);
        expect(executeUserAppAction).toHaveBeenCalledTimes(1);
    });

    it('writes an open edit once when the field blurs before the press outside', async () => {
        const trigger = openTempo();
        const edit = openEdit('150');

        fireEvent.blur(edit);
        await pressOutsideUntilClosed();

        expectOneUpdate(150);
        expectNoOpenEditAfterReopening(trigger);
        expect(executeUserAppAction).toHaveBeenCalledTimes(1);
    });

    it('writes an open edit once when the BPM readout closes the popover', async () => {
        const trigger = openTempo();
        openEdit('150');

        fireEvent.click(trigger);

        await waitFor(() => {
            expect(popover()).not.toBeInTheDocument();
        });
        expectOneUpdate(150);
        expectNoOpenEditAfterReopening(trigger);
    });

    it.each(['19', '1000'])('drops the open edit "%s" when the popover closes', async (value) => {
        const trigger = openTempo();
        openEdit(value);

        fireEvent.click(trigger);

        await waitFor(() => {
            expect(popover()).not.toBeInTheDocument();
        });
        expect(executeUserAppAction).not.toHaveBeenCalled();
        expectNoOpenEditAfterReopening(trigger);
    });

    it.each([
        { way: 'outside press', leave: reopenAfterOutsidePress },
        { way: 'Enter', leave: pressEnter },
        { way: 'readout', leave: reopenAfterReadoutClose },
    ])(
        'writes nothing when the change is edited elsewhere and the untouched row is left by $way',
        async ({ leave }) => {
            const trigger = openTempo();
            fireEvent.click(screen.getByRole('button', { name: ROW }));
            const edit = screen.getByRole('spinbutton', { name: EDIT });
            act(() => {
                tempoMapStore.set({ changes: [{ id: 'c1', beat: 4, tempo: 160, curve: 'instant' }] });
            });

            await leave(trigger, edit);

            expect(screen.queryByRole('spinbutton', { name: EDIT })).not.toBeInTheDocument();
            expect(screen.getByRole('button', { name: '160 BPM at beat 4. Click to edit.' })).toBeInTheDocument();
            expect(executeUserAppAction).not.toHaveBeenCalled();
        }
    );

    it('ignores Enter and Escape while the row edit is composing', () => {
        openTempo();
        const edit = openEdit('150');

        fireEvent.keyDown(edit, { key: 'Enter', isComposing: true });
        fireEvent.keyDown(edit, { key: 'Escape', isComposing: true });

        expect(popover()).toBeInTheDocument();
        expect(screen.getByRole('spinbutton', { name: EDIT })).toHaveValue(150);
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('stays open on a composing Escape with no edit open', () => {
        openTempo();

        fireEvent.keyDown(screen.getByRole('spinbutton', { name: 'New tempo change beat' }), {
            key: 'Escape',
            isComposing: true,
        });

        expect(popover()).toBeInTheDocument();
    });
});
