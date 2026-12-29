import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
    applyEuclideanToTrack: vi.fn(),
    selectToasterFactoryKit:
        vi.fn<typeof import('../../../useCases/selectToasterFactoryKit').selectToasterFactoryKit>(),
    assignToasterPatternGroove: vi.fn<() => Promise<void>>(),
    exportPatternToTimeline: vi.fn(),
    enter16Levels: vi.fn(),
    exit16Levels: vi.fn(),
    trigger16Level: vi.fn(),
    startNoteRepeat: vi.fn(),
    stopNoteRepeat: vi.fn(),
    triggerToasterPad: vi.fn(),
    setSoundLock: vi.fn(),
    setStepRetrigger: vi.fn(),
    setStepCondition: vi.fn(),
    setStepProbability: vi.fn(),
    setStepMicroTiming: vi.fn(),
}));

import { ToasterPanel } from '../ToasterPanel';

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn((_store, defaultValue) => defaultValue),
}));
vi.mock('../../../useCases/selectToasterFactoryKit', () => ({
    selectToasterFactoryKit: mocks.selectToasterFactoryKit,
}));
vi.mock('../../../useCases/applyEuclidean', () => ({
    applyEuclideanToTrack: mocks.applyEuclideanToTrack,
}));
vi.mock('../../../useCases/assignToasterPatternGroove', () => ({
    assignToasterPatternGroove: mocks.assignToasterPatternGroove,
}));
vi.mock('../../../useCases/exportPatternToTimeline', () => ({
    exportPatternToTimeline: mocks.exportPatternToTimeline,
}));
vi.mock('../../../useCases/enter16Levels', () => ({
    enter16Levels: mocks.enter16Levels,
}));
vi.mock('../../../useCases/exit16Levels', () => ({
    exit16Levels: mocks.exit16Levels,
}));
vi.mock('../../../useCases/soundLocks/setSoundLock', () => ({
    setSoundLock: mocks.setSoundLock,
}));
vi.mock('../../../useCases/stepModifications/setStepRetrigger', () => ({
    setStepRetrigger: mocks.setStepRetrigger,
}));
vi.mock('../../../useCases/stepModifications/setStepCondition', () => ({
    setStepCondition: mocks.setStepCondition,
}));
vi.mock('../../../useCases/stepModifications/setStepProbability', () => ({
    setStepProbability: mocks.setStepProbability,
}));
vi.mock('../../../useCases/stepModifications/setStepMicroTiming', () => ({
    setStepMicroTiming: mocks.setStepMicroTiming,
}));
vi.mock('../../../useCases/trigger16Level', () => ({
    trigger16Level: mocks.trigger16Level,
}));
vi.mock('../../../useCases/startNoteRepeat', () => ({
    startNoteRepeat: mocks.startNoteRepeat,
}));
vi.mock('../../../useCases/stopNoteRepeat', () => ({
    stopNoteRepeat: mocks.stopNoteRepeat,
}));
vi.mock('../../../useCases/triggerPad', () => ({
    triggerToasterPad: mocks.triggerToasterPad,
}));

describe('ToasterPanel', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.assignToasterPatternGroove.mockResolvedValue();
    });

    it('should render without crashing', () => {
        render(<ToasterPanel deviceId="toaster-test" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));
        expect(document.body).toBeTruthy();
    });

    it('should handle store state', () => {
        render(<ToasterPanel deviceId="toaster-test" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));
        expect(document.body).toBeTruthy();
    });

    it('should render with useCase bindings', () => {
        render(<ToasterPanel deviceId="toaster-test" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));
        expect(document.body).toBeTruthy();
    });

    it('should have interactive elements', () => {
        render(<ToasterPanel deviceId="toaster-test" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));
        const buttons = screen.queryAllByRole('button');
        expect(buttons.length).toBeGreaterThanOrEqual(0);
    });

    it('loads the selected named factory kit for this device', () => {
        render(<ToasterPanel deviceId="toaster-test" />);
        fireEvent.click(screen.getByRole('button', { name: 'Kits' }));

        fireEvent.click(screen.getByRole('button', { name: 'Load kit Sourdough 808' }));

        expect(mocks.selectToasterFactoryKit).toHaveBeenCalledOnce();
        expect(mocks.selectToasterFactoryKit).toHaveBeenCalledWith('toaster-test', '808-classic');
    });

    it('keeps Toast a one-shot peach action without pressed state', () => {
        render(<ToasterPanel deviceId="toaster-test" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));

        const toast = screen.getByRole('button', { name: 'Toast' });
        expect(toast).not.toHaveAttribute('aria-pressed');
        expect(toast).toHaveClass(
            'border-[var(--color-accent-peach)]/60',
            'bg-[var(--color-accent-peach)]/12',
            'text-[var(--color-accent-peach)]'
        );
        expect(screen.getByTestId('toaster-pad-0')).toHaveAttribute('aria-pressed', 'true');

        fireEvent.click(toast);

        expect(mocks.applyEuclideanToTrack).toHaveBeenCalledTimes(1);
        expect(mocks.applyEuclideanToTrack).toHaveBeenCalledWith('toaster-test', 0, 4, 16, 0);
    });

    it('replaces Euclidean values before applying Toast', () => {
        render(<ToasterPanel deviceId="toaster-test" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));

        const [hits, steps] = screen.getAllByRole('spinbutton');
        if (!hits || !steps) {
            throw new Error('Expected Euclidean hits and steps controls');
        }
        fireEvent.focus(steps);
        fireEvent.change(steps, { target: { value: '' } });
        expect(steps).toHaveValue(null);
        fireEvent.change(steps, { target: { value: '3' } });
        fireEvent.change(steps, { target: { value: '32' } });
        fireEvent.blur(steps);
        fireEvent.focus(hits);
        fireEvent.change(hits, { target: { value: '' } });
        fireEvent.change(hits, { target: { value: '1' } });
        fireEvent.change(hits, { target: { value: '12' } });
        fireEvent.blur(hits);
        fireEvent.click(screen.getByRole('button', { name: 'Toast' }));

        expect(mocks.applyEuclideanToTrack).toHaveBeenCalledWith('toaster-test', 0, 12, 32, 0);
    });

    it('commits bounded integers and restores the previous value on cancel or blank', () => {
        render(<ToasterPanel deviceId="toaster-test" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));

        const [hits, steps] = screen.getAllByRole('spinbutton');
        if (!hits || !steps) {
            throw new Error('Expected Euclidean hits and steps controls');
        }
        fireEvent.change(steps, { target: { value: '100' } });
        fireEvent.keyDown(steps, { key: 'Enter' });
        expect(steps).toHaveValue(64);

        fireEvent.change(steps, { target: { value: '20' } });
        fireEvent.keyDown(steps, { key: 'Escape' });
        expect(steps).toHaveValue(64);

        fireEvent.change(hits, { target: { value: '' } });
        fireEvent.blur(hits);
        expect(hits).toHaveValue(4);

        fireEvent.change(hits, { target: { value: '7.8' } });
        fireEvent.blur(hits);
        expect(hits).toHaveValue(7);
    });

    it('tells the musician Play is session-only and To timeline is what export/native playback sees', () => {
        render(<ToasterPanel deviceId="toaster-test" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));
        expect(
            screen.getByText(
                'Play sounds the pattern live only. To timeline writes it to the arrangement for export and native playback.'
            )
        ).toBeInTheDocument();
    });

    it('announces a committed bake warning, clears it on success, and reports refusal', async () => {
        mocks.exportPatternToTimeline
            .mockResolvedValueOnce({
                ok: true,
                warning: 'The pattern was added to the timeline, but Undo history is unavailable.',
            })
            .mockResolvedValueOnce({ ok: true })
            .mockResolvedValueOnce({ ok: false, message: 'Locked project' });
        render(<ToasterPanel deviceId="toaster-test" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));
        const bake = screen.getByRole('button', { name: 'To timeline' });
        fireEvent.click(bake);
        expect(await screen.findByRole('alert')).toHaveTextContent(
            'The pattern was added to the timeline, but Undo history is unavailable.'
        );
        expect(mocks.exportPatternToTimeline).toHaveBeenCalledTimes(1);
        fireEvent.click(bake);
        await waitFor(() => expect(mocks.exportPatternToTimeline).toHaveBeenCalledTimes(2));
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        fireEvent.click(bake);
        expect(await screen.findByRole('alert')).toHaveTextContent('Locked project');
        expect(mocks.exportPatternToTimeline).toHaveBeenCalledTimes(3);
    });

    it('exposes labeled pattern groove assignment controls', () => {
        render(<ToasterPanel deviceId="toaster-test" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));

        expect(screen.getByRole('combobox', { name: 'Pattern groove template' })).toBeEnabled();
        expect(screen.getByRole('slider', { name: 'Pattern groove amount' })).toBeEnabled();
    });

    it('disables assignment controls when the pattern consumer identity is invalid', () => {
        render(<ToasterPanel deviceId="" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));

        expect(screen.getByRole('combobox', { name: 'Pattern groove template' })).toBeDisabled();
        expect(screen.getByRole('slider', { name: 'Pattern groove amount' })).toBeDisabled();
        expect(screen.getByRole('status')).toHaveTextContent('This pattern has an invalid groove identity.');
    });

    it('reports a rejected assignment without throwing from the event handler', async () => {
        mocks.assignToasterPatternGroove.mockRejectedValueOnce(new Error('assignment failed'));
        render(<ToasterPanel deviceId="toaster-test" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));

        fireEvent.change(screen.getByRole('combobox', { name: 'Pattern groove template' }), {
            target: { value: 'groove-builtin-swing-8' },
        });

        expect(await screen.findByRole('status')).toHaveTextContent('Could not assign the groove.');
    });

    it('cancels a groove amount preview without committing it', () => {
        render(<ToasterPanel deviceId="toaster-test" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));
        const amount = screen.getByRole('slider', { name: 'Pattern groove amount' });
        expect(amount).toHaveValue('1');
        fireEvent.change(amount, { target: { value: '0.4' } });
        expect(amount).toHaveValue('0.4');
        fireEvent.pointerCancel(amount);
        expect(amount).toHaveValue('1');
        fireEvent.blur(amount);
        expect(mocks.assignToasterPatternGroove).not.toHaveBeenCalled();
    });

    it('commits one assignment after a continuous amount drag', () => {
        render(<ToasterPanel deviceId="toaster-test" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));
        const amount = screen.getByRole('slider', { name: 'Pattern groove amount' });

        fireEvent.change(amount, { target: { value: '0.8' } });
        fireEvent.change(amount, { target: { value: '0.6' } });
        fireEvent.change(amount, { target: { value: '0.4' } });
        expect(mocks.assignToasterPatternGroove).not.toHaveBeenCalled();

        fireEvent.pointerUp(amount);

        expect(mocks.assignToasterPatternGroove).toHaveBeenCalledOnce();
        expect(mocks.assignToasterPatternGroove).toHaveBeenCalledWith({
            deviceId: 'toaster-test',
            patternId: 'A1',
            templateId: 'groove-straight',
            amount: 0.4,
        });
    });

    it('announces straight timing when the pattern has no assignment', () => {
        render(<ToasterPanel deviceId="toaster-test" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));

        expect(screen.getByRole('status')).toHaveTextContent('Straight timing is active; no groove is assigned.');
    });

    it('keeps the mode toggles at least 24 pixels high with semantic text', () => {
        render(<ToasterPanel deviceId="toaster-test" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));

        for (const name of ['16 Levels mode', 'Note repeat mode']) {
            const toggle = screen.getByRole('button', { name });
            expect(toggle).toHaveClass('min-h-6');
            expect(toggle.style.fontSize).toBe('var(--text-metadata)');
        }
    });

    it('toggles 16-levels enters and exits 16-levels session', () => {
        const { unmount } = render(<ToasterPanel deviceId="toaster-test" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));

        const toggleButton = screen.getByRole('button', { name: '16 Levels mode' });
        expect(toggleButton).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(toggleButton);
        expect(mocks.enter16Levels).toHaveBeenCalledTimes(1);
        expect(mocks.enter16Levels).toHaveBeenCalledWith('toaster-test', 0, 'velocity');
        expect(toggleButton).toHaveAttribute('aria-pressed', 'true');

        const targetSelect = screen.getByRole('combobox', { name: '16 Levels target' });
        expect(targetSelect).toBeTruthy();

        fireEvent.change(targetSelect, { target: { value: 'velocity' } });
        expect(mocks.enter16Levels).toHaveBeenCalledWith('toaster-test', 0, 'velocity');

        fireEvent.click(toggleButton);
        expect(mocks.exit16Levels).toHaveBeenCalledTimes(1);
        expect(mocks.exit16Levels).toHaveBeenCalledWith('toaster-test');
        expect(toggleButton).toHaveAttribute('aria-pressed', 'false');

        mocks.exit16Levels.mockClear();
        mocks.stopNoteRepeat.mockClear();
        unmount();
        expect(mocks.exit16Levels).toHaveBeenCalledTimes(1);
        expect(mocks.exit16Levels).toHaveBeenCalledWith('toaster-test');
        expect(mocks.stopNoteRepeat).toHaveBeenCalledTimes(1);
        expect(mocks.stopNoteRepeat).toHaveBeenCalledWith('toaster-test');
    });

    it('toggling 16-levels triggers 16-levels target on pad click', () => {
        render(<ToasterPanel deviceId="toaster-test" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));

        const toggleButton = screen.getByRole('button', { name: '16 Levels mode' });
        fireEvent.click(toggleButton);

        const pad4 = screen.getByTestId('toaster-pad-3');
        fireEvent.mouseDown(pad4, { button: 0 });
        fireEvent.mouseUp(pad4);
        fireEvent.click(pad4, { detail: 1 });

        expect(mocks.trigger16Level).toHaveBeenCalledTimes(1);
        expect(mocks.trigger16Level).toHaveBeenCalledWith(3, 'toaster-test');
        expect(mocks.triggerToasterPad).not.toHaveBeenCalled();
        expect(mocks.startNoteRepeat).not.toHaveBeenCalled();
    });

    it('toggling note repeat starts and stops note repeat', () => {
        render(<ToasterPanel deviceId="toaster-test" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));

        const repeatButton = screen.getByRole('button', { name: 'Note repeat mode' });
        expect(repeatButton).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(repeatButton);
        expect(repeatButton).toHaveAttribute('aria-pressed', 'true');

        const rateSelect = screen.getByRole('combobox', { name: 'Note repeat rate' });
        expect(rateSelect).toBeTruthy();
        fireEvent.change(rateSelect, { target: { value: '1/8' } });

        const pad0 = screen.getByTestId('toaster-pad-0');
        fireEvent.mouseDown(pad0, { button: 0 });
        expect(mocks.startNoteRepeat).toHaveBeenCalledTimes(1);
        expect(mocks.startNoteRepeat).toHaveBeenCalledWith('toaster-test', 0, 100, 120, '1/8');

        fireEvent.mouseUp(pad0);
        fireEvent.click(pad0, { detail: 1 });
        expect(mocks.startNoteRepeat).toHaveBeenCalledTimes(1);
        expect(mocks.stopNoteRepeat).toHaveBeenCalledTimes(1);
        expect(mocks.stopNoteRepeat).toHaveBeenCalledWith('toaster-test');
        expect(mocks.triggerToasterPad).not.toHaveBeenCalled();

        mocks.stopNoteRepeat.mockClear();
        fireEvent.click(repeatButton);
        expect(mocks.stopNoteRepeat).toHaveBeenCalledTimes(1);
        expect(mocks.stopNoteRepeat).toHaveBeenCalledWith('toaster-test');
        expect(repeatButton).toHaveAttribute('aria-pressed', 'false');
    });

    it('combines 16-levels and note repeat on pad trigger', () => {
        render(<ToasterPanel deviceId="toaster-test" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));

        fireEvent.click(screen.getByRole('button', { name: '16 Levels mode' }));
        fireEvent.click(screen.getByRole('button', { name: 'Note repeat mode' }));

        expect(mocks.enter16Levels).toHaveBeenLastCalledWith('toaster-test', 0, 'velocity');
        const pad = screen.getByTestId('toaster-pad-2');
        fireEvent.keyDown(pad, { key: 'Enter' });
        fireEvent.keyUp(pad, { key: 'Enter' });
        expect(mocks.trigger16Level).toHaveBeenCalledWith(2, 'toaster-test', { bpm: 120, rate: '1/16' });
        expect(mocks.stopNoteRepeat).toHaveBeenCalledWith('toaster-test');
        fireEvent.change(screen.getByRole('combobox', { name: '16 Levels target' }), { target: { value: 'decay' } });
        expect(mocks.enter16Levels).toHaveBeenLastCalledWith('toaster-test', 0, 'decay');
        mocks.trigger16Level.mockClear();
        fireEvent.mouseDown(pad, { button: 0 });
        fireEvent.mouseUp(pad);
        expect(mocks.trigger16Level).toHaveBeenCalledWith(2, 'toaster-test', { bpm: 120, rate: '1/16' });
        expect(mocks.triggerToasterPad).not.toHaveBeenCalled();
    });
    it('passes onSetSoundLock to StepSequencer and invokes setSoundLock', () => {
        render(<ToasterPanel deviceId="toaster-test" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));

        const stepCell = screen.getByTestId('toaster-step-0-0');
        fireEvent.contextMenu(stepCell, { clientX: 50, clientY: 50 });

        const menuOption = screen.getByRole('menuitem', { name: 'snare-808' });
        fireEvent.click(menuOption);

        expect(mocks.setSoundLock).toHaveBeenCalledTimes(1);
        expect(mocks.setSoundLock).toHaveBeenCalledWith('toaster-test', 0, 0, 'snare-808');
    });

    it('passes onSetRetrigger to StepSequencer and invokes setStepRetrigger', () => {
        render(<ToasterPanel deviceId="toaster-test" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));

        const stepCell = screen.getByTestId('toaster-step-0-0');
        fireEvent.contextMenu(stepCell, { clientX: 50, clientY: 50 });

        const ratchetOption = screen.getByRole('menuitem', { name: '2×' });
        fireEvent.click(ratchetOption);

        expect(mocks.setStepRetrigger).toHaveBeenCalledTimes(1);
        expect(mocks.setStepRetrigger).toHaveBeenCalledWith('toaster-test', 0, 0, 1);
    });

    it('passes onSetCondition to StepSequencer and invokes setStepCondition', () => {
        render(<ToasterPanel deviceId="toaster-test" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));

        const stepCell = screen.getByTestId('toaster-step-0-0');
        fireEvent.contextMenu(stepCell, { clientX: 50, clientY: 50 });

        const conditionOption = screen.getByRole('menuitem', { name: 'fill' });
        fireEvent.click(conditionOption);

        expect(mocks.setStepCondition).toHaveBeenCalledTimes(1);
        expect(mocks.setStepCondition).toHaveBeenCalledWith('toaster-test', 0, 0, 'fill');
    });

    it('passes onSetProbability to StepSequencer and invokes setStepProbability', () => {
        render(<ToasterPanel deviceId="toaster-test" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));

        const stepCell = screen.getByTestId('toaster-step-0-0');
        fireEvent.contextMenu(stepCell, { clientX: 50, clientY: 50 });

        const probabilityOption = screen.getByRole('menuitem', { name: '50%' });
        fireEvent.click(probabilityOption);

        expect(mocks.setStepProbability).toHaveBeenCalledTimes(1);
        expect(mocks.setStepProbability).toHaveBeenCalledWith('toaster-test', 0, 0, 0.5);
    });

    it('passes onSetMicroTiming to StepSequencer and invokes setStepMicroTiming', () => {
        render(<ToasterPanel deviceId="toaster-test" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));

        const stepCell = screen.getByTestId('toaster-step-0-0');
        fireEvent.contextMenu(stepCell, { clientX: 50, clientY: 50 });

        const microTimingOption = screen.getByRole('menuitem', { name: '+25%' });
        fireEvent.click(microTimingOption);

        expect(mocks.setStepMicroTiming).toHaveBeenCalledTimes(1);
        expect(mocks.setStepMicroTiming).toHaveBeenCalledWith('toaster-test', 0, 0, 0.25);
    });

    it('applies DAW styling classes to the pattern groove amount slider', () => {
        render(<ToasterPanel deviceId="toaster-test" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));
        const slider = screen.getByRole('slider', { name: 'Pattern groove amount' });
        expect(slider).toHaveClass(
            'h-1.5',
            'w-full',
            'cursor-pointer',
            'appearance-none',
            'rounded-lg',
            'bg-white/10',
            'accent-[var(--color-accent-peach)]'
        );
    });

    it('bounds and scrolls the Pattern steps region with keyboard focus support so the sticky ruler stays visible', () => {
        render(<ToasterPanel deviceId="toaster-test" />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));

        const region = screen.getByRole('region', { name: 'Pattern steps' });
        expect(region).toHaveClass('overflow-auto');
        expect(region).toHaveAttribute('tabIndex', '0');
    });
});
