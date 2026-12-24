import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerToasterDevice, resetToasterDeviceLifecycleState, toasterStore } from '../../../stores/toasterStore';
import { ToasterPanel } from '../ToasterPanel';

const mocks = vi.hoisted(() => ({
    applyEuclideanToTrack: vi.fn(),
    assignToasterPatternGroove: vi.fn<(input: unknown) => Promise<void>>(),
    copyMorphTargetPattern: vi.fn<(deviceId: string) => Promise<boolean>>(),
    exportPatternToTimeline: vi.fn<(deviceId: string) => Promise<{ ok: false; message: string }>>(),
}));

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
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
    });

    afterEach(() => {
        cleanup();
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

    it('holds Euclid hits to 0 through 32 and steps to 1 through 64', () => {
        renderPanel();
        const hits = screen.getByRole('spinbutton', { name: 'Hits' });
        const steps = screen.getByRole('spinbutton', { name: 'Steps' });

        fireEvent.change(hits, { target: { value: '99' } });
        fireEvent.change(steps, { target: { value: '0' } });

        expect(hits).toHaveValue(32);
        expect(steps).toHaveValue(1);
    });

    it('commits one groove assignment when a drag on the amount ends', () => {
        renderPanel();
        const amount = amountBox();

        fireEvent.pointerDown(amount, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(amount, { pointerId: 1, clientY: 160 });
        fireEvent.pointerMove(amount, { pointerId: 1, clientY: 220 });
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
        fireEvent.pointerMove(amount, { pointerId: 1, clientY: 220 });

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

    it('wraps the messages, newest kind first, with the lasting morph one last', async () => {
        mocks.copyMorphTargetPattern.mockResolvedValue(false);
        mocks.assignToasterPatternGroove.mockRejectedValue(new Error('assignment failed'));
        mocks.exportPatternToTimeline.mockResolvedValue({ ok: false, message: 'Nothing to write.' });
        renderPanel();
        const target = screen.getByRole('combobox', { name: 'Morph B target' });
        const copy = within(target).getByRole('option', { name: 'Copy this pattern as B' });

        await act(async () => {
            fireEvent.change(target, { target: { value: copy.getAttribute('value') } });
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

    it('offers the B copy from the morph target list with a single pattern', () => {
        renderPanel();
        const target = screen.getByRole('combobox', { name: 'Morph B target' });
        const copy = within(target).getByRole('option', { name: 'Copy this pattern as B' });
        expect(screen.queryByRole('spinbutton', { name: 'Position' })).not.toBeInTheDocument();

        fireEvent.change(target, { target: { value: copy.getAttribute('value') } });

        expect(mocks.copyMorphTargetPattern).toHaveBeenCalledOnce();
        expect(mocks.copyMorphTargetPattern).toHaveBeenCalledWith(DEVICE_ID);
    });
});
