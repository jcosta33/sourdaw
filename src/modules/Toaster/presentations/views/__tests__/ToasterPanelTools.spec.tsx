import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultGrooveTemplateState, grooveTemplateStore } from '#/modules/MIDI/stores';

import { createDefaultKit } from '../../../models/ToasterKit';
import {
    registerToasterDevice,
    resetToasterDeviceLifecycleState,
    toasterStore,
    updateKit,
} from '../../../stores/toasterStore';
import { ToasterPanel } from '../ToasterPanel';

const mocks = vi.hoisted(() => ({
    applyEuclideanToTrack: vi.fn(),
    assignToasterPatternGroove: vi.fn<(input: unknown) => Promise<void>>(),
    copyMorphTargetPattern: vi.fn<(deviceId: string) => Promise<boolean>>(),
    exportPatternToTimeline: vi.fn<(deviceId: string) => Promise<{ ok: false; message: string }>>(),
    setMorphTarget: vi.fn<(deviceId: string, targetPatternId: string | null) => Promise<boolean>>(),
    toggleMorph: vi.fn<(deviceId: string) => Promise<boolean>>(),
    setMorphPosition: vi.fn<(deviceId: string, position: number) => Promise<boolean>>(),
}));

vi.mock('../../../useCases/setMorphPosition/setMorphTarget', () => ({ setMorphTarget: mocks.setMorphTarget }));
vi.mock('../../../useCases/setMorphPosition/toggleMorph', () => ({ toggleMorph: mocks.toggleMorph }));
vi.mock('../../../useCases/setMorphPosition/setMorphPosition', () => ({ setMorphPosition: mocks.setMorphPosition }));

vi.mock('../../../useCases/exportPatternToTimeline', () => ({
    exportPatternToTimeline: mocks.exportPatternToTimeline,
}));

vi.mock('../../../useCases/applyEuclidean', () => ({ applyEuclideanToTrack: mocks.applyEuclideanToTrack }));
vi.mock('../../../useCases/assignToasterPatternGroove', () => ({
    assignToasterPatternGroove: mocks.assignToasterPatternGroove,
}));
vi.mock('../../../useCases/copyMorphTargetPattern', () => ({
    copyMorphTargetPattern: mocks.copyMorphTargetPattern,
}));

const DEVICE_ID = 'toaster-tools-1';
const STRAIGHT = 'Straight timing is active; no groove is assigned.';

function renderPanel(): void {
    registerToasterDevice(DEVICE_ID);
    render(<ToasterPanel deviceId={DEVICE_ID} />);
}

/** A second pattern, B1, as the morph target of the first. */
function addMorphTarget(): void {
    const kit = createDefaultKit();
    const [first] = kit.patterns;
    if (!first) {
        throw new Error('The default kit has a pattern');
    }
    act(() =>
        updateKit(DEVICE_ID, {
            patterns: [first, { ...first, id: 'B1', name: 'Pattern B1' }],
            morph: { enabled: false, targetPatternId: 'B1', position: 0 },
        })
    );
}

function templateId(name: string): string {
    const template = defaultGrooveTemplateState.templates.find((candidate) => candidate.name === name);
    if (!template) {
        throw new Error(`There is no groove template called ${name}`);
    }
    return template.id;
}

function assignStoredGroove(name: string): void {
    act(() =>
        grooveTemplateStore.set({
            ...defaultGrooveTemplateState,
            assignments: [
                { consumerType: 'toaster-pattern', consumerId: 'A1', templateId: templateId(name), amount: 1 },
            ],
        })
    );
}

function copyButton(): HTMLElement {
    return screen.getByRole('button', { name: 'Copy as B' });
}

function amountBox(): HTMLElement {
    return screen.getByRole('spinbutton', { name: 'Pattern groove amount' });
}

function knobNames(region: string): Array<string | null> {
    return within(screen.getByRole('region', { name: region }))
        .getAllByRole('slider')
        .map((knob) => knob.getAttribute('aria-label'));
}

describe('Toaster footer tools', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.assignToasterPatternGroove.mockResolvedValue();
        mocks.copyMorphTargetPattern.mockResolvedValue(true);
        mocks.setMorphTarget.mockResolvedValue(true);
        mocks.toggleMorph.mockResolvedValue(true);
        mocks.setMorphPosition.mockResolvedValue(true);
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
    });

    afterEach(() => {
        cleanup();
        grooveTemplateStore.set(defaultGrooveTemplateState);
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
    });

    it('names the selected pad and orders the knobs of both groups', () => {
        renderPanel();

        const pad = screen.getByRole('region', { name: 'Selected pad' });
        expect(within(pad).getByRole('heading', { level: 2 })).toHaveTextContent('Kick');
        expect(knobNames('Selected pad')).toEqual(['Hit', 'Tone', 'Crunch', 'Level', 'Pan', 'Bright']);
        expect(knobNames('Kit')).toEqual(['Swing', 'Space', 'Spray', 'Bits', 'Dust', 'Master']);
    });

    // The pads print no level, so the chosen pad's knob is where one pad's level is read.
    it("writes the chosen pad's level as a percentage on its knob, and follows it", () => {
        renderPanel();
        const kit = createDefaultKit();

        act(() =>
            updateKit(DEVICE_ID, {
                pads: kit.pads.map((pad, index) => (index === 0 ? { ...pad, volume: 0.65 } : pad)),
            })
        );

        const level = screen.getByRole('slider', { name: 'Level' });
        expect(level).toHaveAttribute('aria-valuenow', '0.65');
        expect(level).toHaveAttribute('aria-valuetext', '65%');
        expect(screen.getByRole('region', { name: 'Selected pad' })).toHaveTextContent('65%');
    });

    it('gives the reason on a knob the pad sound cannot use, on focus too', () => {
        renderPanel();
        const crunch = screen.getByRole('slider', { name: 'Crunch' });

        expect(crunch).toHaveAttribute('aria-disabled', 'true');
        expect(crunch).toHaveAccessibleDescription('Crunch is unavailable for this pad sound');
        expect(screen.queryByText(/unavailable ·/i)).not.toBeInTheDocument();
        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

        act(() => crunch.focus());

        expect(screen.getByRole('tooltip')).toHaveTextContent('Crunch is unavailable for this pad sound');
    });

    it('fades the dial of an unavailable knob, and not its name or value', () => {
        renderPanel();
        const crunch = screen.getByRole('slider', { name: 'Crunch' });
        const lines = crunch.closest('[data-slot="device-knob"]')?.querySelectorAll(':scope > span') ?? [];

        expect(crunch.querySelector('.rounded-full')).toHaveClass('opacity-45');
        expect(lines).toHaveLength(2);
        for (const line of lines) {
            expect(line).not.toHaveClass('opacity-45');
        }
    });

    it('fills the selected pad from the Euclid boxes with Toast it', () => {
        renderPanel();
        const toast = screen.getByRole('button', { name: 'Toast it' });
        expect(toast).not.toHaveAttribute('aria-pressed');

        fireEvent.change(screen.getByRole('spinbutton', { name: 'Hits' }), { target: { value: '5' } });
        fireEvent.change(screen.getByRole('spinbutton', { name: 'Steps' }), { target: { value: '12' } });
        fireEvent.click(toast);

        expect(mocks.applyEuclideanToTrack).toHaveBeenCalledOnce();
        expect(mocks.applyEuclideanToTrack).toHaveBeenCalledWith(DEVICE_ID, 0, 5, 12, 0);
    });

    it('fills the pad that is selected, not the first', () => {
        renderPanel();
        fireEvent.click(screen.getByTestId('toaster-pad-2'));

        fireEvent.click(screen.getByRole('button', { name: 'Toast it' }));

        expect(mocks.applyEuclideanToTrack).toHaveBeenCalledWith(DEVICE_ID, 2, 4, 16, 0);
    });

    it('clamps Euclid hits to 0 through 32 and steps to 1 through 64 when committed', () => {
        renderPanel();
        const hits = screen.getByRole('spinbutton', { name: 'Hits' });
        const steps = screen.getByRole('spinbutton', { name: 'Steps' });

        fireEvent.change(hits, { target: { value: '99' } });
        fireEvent.change(steps, { target: { value: '0' } });
        fireEvent.blur(hits);
        fireEvent.blur(steps);

        expect(hits).toHaveValue(32);
        expect(steps).toHaveValue(1);

        fireEvent.change(hits, { target: { value: '-3' } });
        fireEvent.change(steps, { target: { value: '99' } });
        fireEvent.blur(hits);
        fireEvent.blur(steps);

        expect(hits).toHaveValue(0);
        expect(steps).toHaveValue(64);
    });

    it.each(['a drag', 'arrow keys'])('writes no groove when %s bring the amount back to where it began', (by) => {
        renderPanel();
        const amount = amountBox();

        if (by === 'a drag') {
            fireEvent.pointerDown(amount, { button: 0, pointerId: 1, clientY: 100 });
            fireEvent.pointerMove(amount, { pointerId: 1, clientY: 220, buttons: 1 });
            fireEvent.pointerMove(amount, { pointerId: 1, clientY: 100, buttons: 1 });
            fireEvent.pointerUp(amount, { pointerId: 1 });
        } else {
            fireEvent.keyDown(amount, { key: 'ArrowDown' });
            fireEvent.keyDown(amount, { key: 'ArrowUp' });
            fireEvent.keyUp(amount, { key: 'ArrowUp' });
        }

        expect(amount).toHaveValue('100%');
        expect(mocks.assignToasterPatternGroove).not.toHaveBeenCalled();
    });

    it('drops an Escaped drag for good and keeps the press from the kit list', () => {
        renderPanel();
        fireEvent.click(screen.getByRole('button', { name: 'Kits' }), { detail: 1 });
        const amount = amountBox();
        fireEvent.pointerDown(amount, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(amount, { pointerId: 1, clientY: 220, buttons: 1 });

        const unhandled = fireEvent.keyDown(amount, { key: 'Escape' });
        fireEvent.pointerMove(amount, { pointerId: 1, clientY: 260, buttons: 1 });

        expect(unhandled).toBe(false);
        expect(amount).toHaveValue('100%');
        expect(screen.getByRole('textbox', { name: 'Search Toaster kits' })).toBeInTheDocument();
    });

    it('assigns the groove that is chosen, at the amount it has', () => {
        renderPanel();

        fireEvent.change(screen.getByRole('combobox', { name: 'Pattern groove template' }), {
            target: { value: templateId('Light Swing') },
        });

        expect(mocks.assignToasterPatternGroove.mock.calls).toEqual([
            [{ deviceId: DEVICE_ID, patternId: 'A1', templateId: templateId('Light Swing'), amount: 1 }],
        ]);
    });

    it('names the assigned groove, so a change from one to another is new text', () => {
        renderPanel();
        assignStoredGroove('Light Swing');
        expect(screen.getByRole('status')).toHaveTextContent('Light Swing is compatible with this pattern.');

        assignStoredGroove('Heavy Swing');

        expect(screen.getByRole('status')).toHaveTextContent('Heavy Swing is compatible with this pattern.');
    });

    it('sends the morph target, on and off, and position that are chosen', () => {
        renderPanel();
        addMorphTarget();
        const target = screen.getByRole('combobox', { name: 'Morph B target' });

        fireEvent.change(target, { target: { value: '' } });
        fireEvent.change(target, { target: { value: 'B1' } });
        fireEvent.click(screen.getByRole('button', { name: 'Morph off' }));
        fireEvent.keyDown(screen.getByRole('spinbutton', { name: 'Morph position' }), { key: 'PageUp' });

        expect(mocks.setMorphTarget.mock.calls).toEqual([
            [DEVICE_ID, null],
            [DEVICE_ID, 'B1'],
        ]);
        expect(mocks.toggleMorph.mock.calls).toEqual([[DEVICE_ID]]);
        expect(mocks.setMorphPosition.mock.calls).toEqual([[DEVICE_ID, 0.1]]);
    });

    it('raises no alert when an arrow repeats before the first write has landed', async () => {
        // As the real write does: each waits for the one before, and refuses a position already there.
        let tail: Promise<unknown> = Promise.resolve();
        mocks.setMorphPosition.mockImplementation((deviceId, position) => {
            const write = tail.then(() => {
                if (toasterStore.value?.[deviceId]?.kit.morph?.position === position) {
                    return false;
                }
                updateKit(deviceId, { morph: { enabled: false, targetPatternId: 'B1', position } });
                return true;
            });
            tail = write;
            return write;
        });
        renderPanel();
        addMorphTarget();
        const position = screen.getByRole('spinbutton', { name: 'Morph position' });

        await act(async () => {
            fireEvent.keyDown(position, { key: 'ArrowUp' });
            fireEvent.keyDown(position, { key: 'ArrowUp' });
        });

        expect(mocks.setMorphPosition.mock.calls).toEqual([
            [DEVICE_ID, 0.01],
            [DEVICE_ID, 0.01],
        ]);
        expect(position).toHaveValue('1%');
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('raises an alert when a morph position write is refused', async () => {
        mocks.setMorphPosition.mockResolvedValue(false);
        renderPanel();
        addMorphTarget();

        await act(async () => {
            fireEvent.keyDown(screen.getByRole('spinbutton', { name: 'Morph position' }), { key: 'ArrowUp' });
        });

        expect(screen.getByRole('alert')).toHaveTextContent('Could not change morph position.');
    });

    it('shows the written morph position again after the panel is mounted anew', () => {
        mocks.setMorphPosition.mockImplementation(async (deviceId, position) => {
            updateKit(deviceId, { morph: { enabled: false, targetPatternId: 'B1', position } });
            return true;
        });
        renderPanel();
        addMorphTarget();
        const position = screen.getByRole('spinbutton', { name: 'Morph position' });
        fireEvent.change(position, { target: { value: '40' } });
        act(() => {
            fireEvent.keyDown(position, { key: 'Enter' });
        });

        cleanup();
        render(<ToasterPanel deviceId={DEVICE_ID} />);

        expect(screen.getByRole('spinbutton', { name: 'Morph position' })).toHaveValue('40%');
    });

    it('keeps the id the packaged desktop check asks of the morph target list', () => {
        renderPanel();

        expect(screen.getByRole('combobox', { name: 'Morph B target' })).toHaveAttribute(
            'id',
            `toaster-morph-target-${DEVICE_ID}`
        );
    });

    it('gives a message and the readout the narrow-width row classes, which the readout lacks without one', async () => {
        mocks.copyMorphTargetPattern.mockResolvedValue(false);
        renderPanel();
        const readout = screen.getByTestId('toaster-step-readout');
        expect(readout).not.toHaveClass('@max-[600px]:ml-auto');
        await act(async () => {
            fireEvent.click(copyButton());
        });

        expect(screen.getByRole('alert').parentElement).toHaveClass(
            '@max-[600px]:order-last',
            '@max-[600px]:basis-full',
            '@min-[936px]:@max-[1014px]:order-last',
            '@min-[936px]:@max-[1014px]:basis-full'
        );
        expect(readout).toHaveClass('@max-[600px]:ml-auto', '@min-[936px]:@max-[1014px]:ml-auto');
    });

    it('commits one groove assignment when a drag on the amount ends', () => {
        renderPanel();
        const amount = amountBox();

        fireEvent.pointerDown(amount, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(amount, { pointerId: 1, clientY: 160, buttons: 1 });
        fireEvent.pointerMove(amount, { pointerId: 1, clientY: 220, buttons: 1 });
        expect(amount).toHaveValue('40%');
        expect(mocks.assignToasterPatternGroove).not.toHaveBeenCalled();
        fireEvent.pointerUp(amount, { pointerId: 1 });

        expect(mocks.assignToasterPatternGroove).toHaveBeenCalledOnce();
        expect(mocks.assignToasterPatternGroove).toHaveBeenCalledWith({
            deviceId: DEVICE_ID,
            patternId: 'A1',
            templateId: 'groove-straight',
            amount: 0.4,
        });
    });

    it.each(['pointer cancel', 'Escape'])('drops a groove amount drag on %s', (ending) => {
        renderPanel();
        const amount = amountBox();
        fireEvent.pointerDown(amount, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(amount, { pointerId: 1, clientY: 220, buttons: 1 });

        if (ending === 'Escape') {
            fireEvent.keyDown(amount, { key: 'Escape' });
        } else {
            fireEvent.pointerCancel(amount, { pointerId: 1 });
        }
        fireEvent.pointerUp(amount, { pointerId: 1 });
        fireEvent.blur(amount);

        expect(amount).toHaveValue('100%');
        expect(mocks.assignToasterPatternGroove).not.toHaveBeenCalled();
    });

    it('previews arrow steps on the groove amount and commits on release', () => {
        renderPanel();
        const amount = amountBox();

        fireEvent.keyDown(amount, { key: 'ArrowDown' });
        fireEvent.keyDown(amount, { key: 'ArrowDown' });
        expect(amount).toHaveValue('98%');
        expect(amount).toHaveAttribute('aria-valuenow', '98');
        expect(mocks.assignToasterPatternGroove).not.toHaveBeenCalled();
        fireEvent.keyUp(amount, { key: 'ArrowDown' });

        expect(mocks.assignToasterPatternGroove).toHaveBeenCalledOnce();
        expect(mocks.assignToasterPatternGroove).toHaveBeenCalledWith(expect.objectContaining({ amount: 0.98 }));
    });

    it('commits a typed groove amount on Enter and leaves it alone on Escape', () => {
        renderPanel();
        const amount = amountBox();

        fireEvent.change(amount, { target: { value: '25' } });
        fireEvent.keyDown(amount, { key: 'Escape' });
        fireEvent.blur(amount);
        expect(amount).toHaveValue('100%');
        expect(mocks.assignToasterPatternGroove).not.toHaveBeenCalled();

        fireEvent.change(amount, { target: { value: '25' } });
        fireEvent.keyDown(amount, { key: 'Enter' });

        expect(mocks.assignToasterPatternGroove).toHaveBeenCalledOnce();
        expect(mocks.assignToasterPatternGroove).toHaveBeenCalledWith(expect.objectContaining({ amount: 0.25 }));
    });

    it('describes straight timing on the groove controls without raising an alert', () => {
        renderPanel();

        expect(screen.getByRole('combobox', { name: 'Pattern groove template' })).toHaveAccessibleDescription(STRAIGHT);
        expect(amountBox()).toHaveAccessibleDescription(STRAIGHT);
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('says straight timing in a status kept for screen readers', () => {
        renderPanel();

        const status = screen.getByRole('status');

        expect(status).toHaveTextContent(STRAIGHT);
        expect(status).toHaveClass('sr-only');
    });

    it('raises one alert, and empties the status, when a groove cannot be assigned', async () => {
        mocks.assignToasterPatternGroove.mockRejectedValueOnce(new Error('assignment failed'));
        renderPanel();

        fireEvent.change(screen.getByRole('combobox', { name: 'Pattern groove template' }), {
            target: { value: 'groove-builtin-swing-8' },
        });

        const alert = await screen.findByRole('alert');
        expect(alert).toHaveTextContent('Could not assign the groove.');
        expect(screen.getByRole('status')).toBeEmptyDOMElement();
    });

    it('joins the messages as To timeline, groove, then morph, without a truncate class', async () => {
        mocks.copyMorphTargetPattern.mockResolvedValue(false);
        mocks.assignToasterPatternGroove.mockRejectedValue(new Error('assignment failed'));
        mocks.exportPatternToTimeline.mockResolvedValue({ ok: false, message: 'Nothing to write.' });
        renderPanel();

        await act(async () => {
            fireEvent.click(copyButton());
        });
        await act(async () => {
            fireEvent.change(screen.getByRole('combobox', { name: 'Pattern groove template' }), {
                target: { value: 'groove-builtin-swing-8' },
            });
        });
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'To timeline' }));
        });

        const alert = screen.getByRole('alert');
        expect(alert.textContent).toBe(
            'Nothing to write. Could not assign the groove. The previous assignment is still active. ' +
                'Could not create the B copy.'
        );
        expect(alert).not.toHaveClass('truncate');
        expect(alert).not.toHaveAttribute('title');
    });

    it('offers the B copy from a button with a single pattern', () => {
        renderPanel();
        expect(screen.queryByRole('spinbutton', { name: 'Morph position' })).not.toBeInTheDocument();

        fireEvent.click(copyButton());

        expect(mocks.copyMorphTargetPattern).toHaveBeenCalledOnce();
        expect(mocks.copyMorphTargetPattern).toHaveBeenCalledWith(DEVICE_ID);
    });

    it('says on the copy button what it does', () => {
        renderPanel();

        expect(copyButton()).toHaveTextContent('Copy as B');
        expect(copyButton()).toHaveAttribute('title', 'Make a copy of the chosen pattern and set it as B');
    });

    it('stands as high as the dropdown beside it', () => {
        renderPanel();

        expect(screen.getByRole('combobox', { name: 'Morph B target' })).toHaveClass('h-7');
        expect(copyButton()).toHaveClass('h-7');
    });

    it('never copies from the morph target list, however it is stepped through', () => {
        renderPanel();
        const target = screen.getByRole('combobox', { name: 'Morph B target' });
        const options = within(target).getAllByRole('option');

        fireEvent.keyDown(target, { key: 'ArrowDown' });
        for (const option of options) {
            fireEvent.change(target, { target: { value: option.getAttribute('value') } });
        }

        expect(options.map((option) => option.textContent)).toEqual([
            'Choose a pattern',
            'Pattern A1 (selected for editing)',
        ]);
        expect(mocks.copyMorphTargetPattern).not.toHaveBeenCalled();
    });

    it('takes the copy button away while B is chosen, and gives it back when B is not', async () => {
        mocks.setMorphTarget.mockImplementation(async (deviceId, targetPatternId) => {
            updateKit(deviceId, { morph: { enabled: false, targetPatternId, position: 0 } });
            return true;
        });
        renderPanel();
        addMorphTarget();
        expect(screen.queryByRole('button', { name: 'Copy as B' })).not.toBeInTheDocument();

        await act(async () => {
            fireEvent.change(screen.getByRole('combobox', { name: 'Morph B target' }), { target: { value: '' } });
        });

        expect(copyButton()).toBeInTheDocument();
    });

    it('moves focus from the copy button to the B list once the copy is B', async () => {
        mocks.copyMorphTargetPattern.mockImplementation(async () => {
            addMorphTarget();
            return true;
        });
        renderPanel();
        copyButton().focus();

        await act(async () => {
            fireEvent.click(copyButton());
        });

        expect(screen.getByRole('combobox', { name: 'Morph B target' })).toHaveFocus();
    });

    it('keeps focus on the copy button when the copy fails, and says so', async () => {
        mocks.copyMorphTargetPattern.mockResolvedValue(false);
        renderPanel();
        copyButton().focus();

        await act(async () => {
            fireEvent.click(copyButton());
        });

        expect(copyButton()).toHaveFocus();
        expect(screen.getByRole('alert')).toHaveTextContent('Could not create the B copy.');
    });

    it('leaves focus where the musician moved it while the copy was being made', async () => {
        const copy = Promise.withResolvers<boolean>();
        mocks.copyMorphTargetPattern.mockReturnValue(copy.promise);
        renderPanel();
        copyButton().focus();
        fireEvent.click(copyButton());
        amountBox().focus();

        await act(async () => {
            addMorphTarget();
            copy.resolve(true);
        });

        expect(amountBox()).toHaveFocus();
    });

    // In the app React redraws on the store write before the copy's result reaches the button. Flushing the
    // write in an act of its own, ahead of resolving, puts these two cases in that order.
    it('moves focus to the B list when the write is refused but the session took the copy', async () => {
        const copy = Promise.withResolvers<boolean>();
        mocks.copyMorphTargetPattern.mockReturnValue(copy.promise);
        renderPanel();
        copyButton().focus();
        fireEvent.click(copyButton());

        addMorphTarget();
        expect(screen.queryByRole('button', { name: 'Copy as B' })).not.toBeInTheDocument();
        await act(async () => copy.resolve(false));

        expect(screen.getByRole('combobox', { name: 'Morph B target' })).toHaveFocus();
        expect(screen.getByRole('alert')).toHaveTextContent('Could not create the B copy.');
    });

    // A browser that does not focus a button on a mouse press leaves the focus on the page.
    it('leaves focus alone when the copy button never had it', async () => {
        const copy = Promise.withResolvers<boolean>();
        mocks.copyMorphTargetPattern.mockReturnValue(copy.promise);
        renderPanel();
        fireEvent.click(copyButton());

        addMorphTarget();
        await act(async () => copy.resolve(true));

        expect(document.body).toHaveFocus();
    });

    // In the desktop app a mouse press focuses the button, and Space then still plays the transport.
    it('leaves the B list alone when a mouse press gave the copy button its focus', async () => {
        renderPanel();
        const button = copyButton();
        fireEvent.pointerDown(button);
        fireEvent.mouseDown(button);
        button.focus();
        fireEvent.pointerUp(button);
        fireEvent.mouseUp(button);
        await act(async () => {
            fireEvent.click(button);
        });

        addMorphTarget();

        expect(screen.getByRole('combobox', { name: 'Morph B target' })).not.toHaveFocus();
    });

    it('hands on keyboard focus even when the copy button is then clicked with the mouse', async () => {
        renderPanel();
        const button = copyButton();
        button.focus();
        fireEvent.pointerDown(button);
        fireEvent.mouseDown(button);
        fireEvent.pointerUp(button);
        fireEvent.mouseUp(button);
        await act(async () => {
            fireEvent.click(button);
        });

        addMorphTarget();

        expect(screen.getByRole('combobox', { name: 'Morph B target' })).toHaveFocus();
    });

    // A touch tap lifts the pointer before the browser sends the mouse events that come with the focus.
    it('leaves the B list alone when a touch tap gave the copy button its focus', async () => {
        renderPanel();
        const button = copyButton();
        fireEvent.pointerDown(button);
        fireEvent.pointerUp(button);
        fireEvent.mouseDown(button);
        button.focus();
        fireEvent.mouseUp(button);
        await act(async () => {
            fireEvent.click(button);
        });

        addMorphTarget();

        expect(screen.getByRole('combobox', { name: 'Morph B target' })).not.toHaveFocus();
    });

    it('hands on keyboard focus that follows a cancelled touch on the copy button', async () => {
        renderPanel();
        const button = copyButton();
        fireEvent.pointerDown(button);
        fireEvent.pointerCancel(button);
        button.focus();
        await act(async () => {
            fireEvent.click(button);
        });

        addMorphTarget();

        expect(screen.getByRole('combobox', { name: 'Morph B target' })).toHaveFocus();
    });

    it('asks for one copy however often the button is pressed before it lands', async () => {
        const copy = Promise.withResolvers<boolean>();
        mocks.copyMorphTargetPattern.mockReturnValueOnce(copy.promise);
        renderPanel();

        fireEvent.click(copyButton());
        fireEvent.click(copyButton());
        fireEvent.click(copyButton());
        expect(mocks.copyMorphTargetPattern).toHaveBeenCalledOnce();

        await act(async () => copy.resolve(false));
        await act(async () => {
            fireEvent.click(copyButton());
        });

        expect(mocks.copyMorphTargetPattern).toHaveBeenCalledTimes(2);
    });
});
