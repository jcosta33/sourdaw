import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDefaultKit } from '../../../models/ToasterKit';
import {
    registerToasterDevice,
    resetToasterDeviceLifecycleState,
    toasterStore,
    updateKit,
    type ToasterState,
} from '../../../stores/toasterStore';
import { getToasterPresetSummaries } from '../../../useCases/getToasterPresetSummaries';
import { ToasterPanel } from '../ToasterPanel';

const mocks = vi.hoisted(() => ({
    selectToasterFactoryKit: vi.fn<(deviceId: string, presetId: string) => Promise<void>>(),
    selectMorphSourcePattern: vi.fn<(deviceId: string, patternId: string) => Promise<boolean>>(),
    setToasterPadParam: vi.fn(),
    copyMorphTargetPattern: vi.fn<(deviceId: string) => Promise<boolean>>(),
}));

vi.mock('../../../useCases/copyMorphTargetPattern', () => ({
    copyMorphTargetPattern: mocks.copyMorphTargetPattern,
}));
vi.mock('../../../useCases/selectToasterFactoryKit', () => ({
    selectToasterFactoryKit: mocks.selectToasterFactoryKit,
}));
vi.mock('../../../useCases/setMorphPosition/selectMorphSourcePattern', () => ({
    selectMorphSourcePattern: mocks.selectMorphSourcePattern,
}));
vi.mock('../../../useCases/toasterParamBridge/setToasterPadParam', () => ({
    setToasterPadParam: mocks.setToasterPadParam,
}));

const DEVICE_ID = 'toaster-views-1';
const PRESETS = getToasterPresetSummaries();

function renderPanel(): void {
    registerToasterDevice(DEVICE_ID);
    render(<ToasterPanel deviceId={DEVICE_ID} />);
}

function writeRecord(changes: Partial<ToasterState>): void {
    const instances = toasterStore.value ?? {};
    const record = instances[DEVICE_ID];
    if (!record) {
        throw new Error('The device must be registered');
    }
    toasterStore.set({ ...instances, [DEVICE_ID]: { ...record, ...changes } });
}

function addPatternB(): void {
    const [first] = createDefaultKit().patterns;
    if (!first) {
        throw new Error('The default kit has a pattern');
    }
    act(() => updateKit(DEVICE_ID, { patterns: [first, { ...first, id: 'B1', name: 'Pattern B1' }] }));
}

function press(name: string): void {
    fireEvent.click(screen.getByRole('button', { name }));
}

function openView(name: 'Pattern' | 'Mixer'): void {
    fireEvent.click(screen.getByRole('tab', { name }));
}

/** Picks from the pattern list, which opens from the name of the pattern on screen. */
async function choosePattern(name: string): Promise<void> {
    fireEvent.keyDown(screen.getByRole('button', { name: /, choose pattern$/u }), { key: 'Enter' });
    await act(async () => {
        fireEvent.click(screen.getByRole('menuitemradio', { name }));
    });
}

describe('Toaster views', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.selectToasterFactoryKit.mockResolvedValue();
        mocks.selectMorphSourcePattern.mockResolvedValue(true);
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
    });

    afterEach(() => {
        cleanup();
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
    });

    it('opens on the pattern, switches to the mixer and back, and keeps the pads mounted', () => {
        renderPanel();
        const pad = screen.getByTestId('toaster-pad-0');
        expect(screen.getByRole('tab', { name: 'Pattern' })).toHaveAttribute('aria-selected', 'true');
        expect(screen.getByRole('tabpanel', { name: 'Pattern' })).toContainElement(
            screen.getByRole('region', { name: 'Pattern steps' })
        );

        openView('Mixer');
        expect(screen.getByRole('tabpanel', { name: 'Mixer' })).toContainElement(
            screen.getByRole('slider', { name: 'Kick volume' })
        );
        expect(screen.queryByRole('region', { name: 'Pattern steps' })).not.toBeInTheDocument();

        openView('Pattern');
        expect(screen.getByRole('region', { name: 'Pattern steps' })).toBeInTheDocument();
        expect(screen.getByTestId('toaster-pad-0')).toBe(pad);
    });

    it('edges the frame round the grid and round the mixer as a device display', () => {
        renderPanel();

        for (const view of ['Pattern', 'Mixer'] as const) {
            openView(view);
            const frame = screen.getByRole('tabpanel', { name: view }).querySelector('[data-recess-edge]');
            expect(frame, view).toHaveClass('shadow-(--shadow-screen)');
        }
    });

    it('switches views without changing the instrument or writing a parameter', () => {
        renderPanel();
        const before = toasterStore.value?.[DEVICE_ID];

        openView('Mixer');
        press('Kits');
        openView('Pattern');

        expect(toasterStore.value?.[DEVICE_ID]).toBe(before);
        expect(mocks.setToasterPadParam).not.toHaveBeenCalled();
        expect(mocks.selectToasterFactoryKit).not.toHaveBeenCalled();
    });

    it('writes a keyboard step on Crunch to the pad drive when the kit has circuit crunch', () => {
        renderPanel();
        act(() => updateKit(DEVICE_ID, { circuitCrunch: true }));
        const knob = screen.getByRole('slider', { name: 'Crunch' });

        fireEvent.keyDown(knob, { key: 'ArrowUp' });

        expect(mocks.setToasterPadParam).toHaveBeenCalledWith(DEVICE_ID, 0, 'drive', expect.any(Number));
    });

    it('opens the kit shelf from the Kits key as an expanded list, with neither view pressed', () => {
        renderPanel();
        const kits = screen.getByRole('button', { name: 'Kits' });
        expect(screen.queryByRole('textbox', { name: 'Search Toaster kits' })).not.toBeInTheDocument();
        expect(kits).toHaveAttribute('aria-expanded', 'false');

        press('Kits');
        expect(kits).toHaveAttribute('aria-expanded', 'true');
        expect(kits).not.toHaveAttribute('aria-pressed');
        const box = document.getElementById(kits.getAttribute('aria-controls') ?? '');
        expect(box).toContainElement(screen.getByRole('textbox', { name: 'Search Toaster kits' }));
        expect(screen.getByRole('tab', { name: 'Pattern' })).toHaveAttribute('aria-selected', 'false');
        expect(screen.getByRole('tab', { name: 'Mixer' })).toHaveAttribute('aria-selected', 'false');
        expect(screen.queryByRole('tabpanel')).not.toBeInTheDocument();

        press('Kits');
        expect(screen.getByRole('region', { name: 'Pattern steps' })).toBeInTheDocument();
    });

    it('steps through the factory kits and wraps at both ends', () => {
        renderPanel();
        const first = PRESETS[0];
        const second = PRESETS[1];
        const last = PRESETS.at(-1);
        act(() => updateKit(DEVICE_ID, { name: first?.name }));

        press('Next kit');
        expect(mocks.selectToasterFactoryKit).toHaveBeenLastCalledWith(DEVICE_ID, second?.id);

        press('Previous kit');
        expect(mocks.selectToasterFactoryKit).toHaveBeenLastCalledWith(DEVICE_ID, last?.id);
        expect(mocks.selectToasterFactoryKit).toHaveBeenCalledTimes(2);

        act(() => updateKit(DEVICE_ID, { name: last?.name }));
        press('Next kit');
        expect(mocks.selectToasterFactoryKit).toHaveBeenLastCalledWith(DEVICE_ID, first?.id);
    });

    it('starts from an end when the kit is none of the factory ones', () => {
        renderPanel();
        act(() => updateKit(DEVICE_ID, { name: 'Imported kit' }));

        press('Next kit');
        expect(mocks.selectToasterFactoryKit).toHaveBeenLastCalledWith(DEVICE_ID, PRESETS[0]?.id);

        press('Previous kit');
        expect(mocks.selectToasterFactoryKit).toHaveBeenLastCalledWith(DEVICE_ID, PRESETS.at(-1)?.id);
    });

    it('cannot step patterns while there is one, and wraps between two', () => {
        renderPanel();
        expect(screen.getByRole('button', { name: 'Previous pattern' })).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Next pattern' })).toBeDisabled();

        addPatternB();
        press('Previous pattern');
        expect(mocks.selectMorphSourcePattern).toHaveBeenLastCalledWith(DEVICE_ID, 'B1');
        press('Next pattern');
        expect(mocks.selectMorphSourcePattern).toHaveBeenLastCalledWith(DEVICE_ID, 'B1');
    });

    it('opens the patterns from the name and selects the one chosen', async () => {
        renderPanel();
        addPatternB();
        const trigger = screen.getByRole('button', { name: 'Pattern A1, choose pattern' });

        fireEvent.keyDown(trigger, { key: 'Enter' });
        await act(async () => {
            fireEvent.click(screen.getByRole('menuitemradio', { name: 'Pattern B1' }));
        });

        expect(mocks.selectMorphSourcePattern.mock.calls).toEqual([[DEVICE_ID, 'B1']]);
    });

    it('keeps a long pattern name whole for a screen reader and in the morph target list', () => {
        const longName = 'Breakbeat with ghost notes';
        renderPanel();
        const [first] = createDefaultKit().patterns;
        if (!first) {
            throw new Error('The default kit has a pattern');
        }

        act(() => updateKit(DEVICE_ID, { patterns: [{ ...first, name: longName }] }));

        const picker = screen.getByRole('group', { name: 'Active pattern' });
        expect(picker.querySelector('[aria-live="polite"]')).toHaveTextContent(longName);
        expect(within(picker).getByRole('button', { name: `${longName}, choose pattern` })).toBeInTheDocument();
        const target = screen.getByRole('combobox', { name: 'Morph B target' });
        expect(within(target).getByRole('option', { name: `${longName} (selected for editing)` })).toBeDisabled();
    });

    it('puts a pattern that could not be selected on the one message line', async () => {
        mocks.selectMorphSourcePattern.mockResolvedValue(false);
        renderPanel();
        addPatternB();
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();

        await act(async () => press('Next pattern'));

        expect(screen.getByRole('alert')).toHaveTextContent('Could not select the pattern.');
    });

    it('shows no message when the chosen pattern is chosen again', async () => {
        // As the real write does: it refuses a pattern that is already chosen.
        mocks.selectMorphSourcePattern.mockResolvedValue(false);
        renderPanel();
        addPatternB();

        await choosePattern('Pattern A1');

        expect(mocks.selectMorphSourcePattern.mock.calls).toEqual([[DEVICE_ID, 'A1']]);
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('clears an older message when the chosen pattern is chosen again, as any pick that holds does', async () => {
        mocks.selectMorphSourcePattern.mockResolvedValue(false);
        mocks.copyMorphTargetPattern.mockResolvedValue(false);
        renderPanel();
        addPatternB();
        await act(async () => press('Copy as B'));
        expect(screen.getByRole('alert')).toHaveTextContent('Could not create the B copy.');

        await choosePattern('Pattern A1');

        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('shows no message when one pattern is picked twice before the first pick lands', async () => {
        const first = Promise.withResolvers<boolean>();
        const second = Promise.withResolvers<boolean>();
        mocks.selectMorphSourcePattern.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
        renderPanel();
        addPatternB();
        await choosePattern('Pattern B1');
        await choosePattern('Pattern B1');

        await act(async () => {
            updateKit(DEVICE_ID, { activePatternId: 'B1' });
            first.resolve(true);
        });
        await act(async () => second.resolve(false));

        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('shows no message for a refused pick that the session keeps', async () => {
        // As a locked project does: the write is refused and the session takes the pick all the same.
        mocks.selectMorphSourcePattern.mockImplementation(async (deviceId, patternId) => {
            updateKit(deviceId, { activePatternId: patternId });
            return false;
        });
        renderPanel();
        addPatternB();

        await choosePattern('Pattern B1');

        expect(screen.getByRole('button', { name: 'Pattern B1, choose pattern' })).toBeInTheDocument();
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('asks for a later pick while an earlier one is still being saved', async () => {
        mocks.selectMorphSourcePattern.mockReturnValueOnce(Promise.withResolvers<boolean>().promise);
        renderPanel();
        addPatternB();

        await choosePattern('Pattern B1');
        await choosePattern('Pattern A1');

        expect(mocks.selectMorphSourcePattern.mock.calls).toEqual([
            [DEVICE_ID, 'B1'],
            [DEVICE_ID, 'A1'],
        ]);
    });

    it('says so when the later pick fails after the earlier one has landed', async () => {
        const earlier = Promise.withResolvers<boolean>();
        const later = Promise.withResolvers<boolean>();
        mocks.selectMorphSourcePattern.mockReturnValueOnce(earlier.promise).mockReturnValueOnce(later.promise);
        renderPanel();
        addPatternB();
        await choosePattern('Pattern B1');
        await choosePattern('Pattern A1');

        await act(async () => {
            updateKit(DEVICE_ID, { activePatternId: 'B1' });
            earlier.resolve(true);
        });
        await act(async () => later.resolve(false));

        expect(screen.getByRole('alert')).toHaveTextContent('Could not select the pattern.');
    });

    it('keeps a row for each of the sixteen pads and marks the selected one', () => {
        renderPanel();

        const names = screen
            .getByRole('region', { name: 'Pattern steps' })
            .querySelectorAll<HTMLElement>('[data-row-name]');

        expect(names).toHaveLength(16);
        expect(names[0]).toHaveTextContent('Kick');
        expect(names[0]).toHaveClass('bg-choice-fill', 'text-choice');
        expect(names[1]).not.toHaveClass('text-choice');
    });

    it("keeps 1px of its room beside a pads column that cannot have its 396px, for a focused pad's ring", () => {
        renderPanel();

        expect(screen.getByRole('region', { name: 'Pads' })).toHaveClass(
            'w-[calc(100%-1px)]',
            'max-w-[396px]',
            '@min-[936px]:w-[396px]'
        );
    });

    it('has scroll padding classes of the name column width and the ruler height', () => {
        renderPanel();
        const well = screen.getByRole('region', { name: 'Pattern steps' });

        expect(well).toHaveClass('scroll-pl-[108px]', 'scroll-pt-[23px]');
        // The sizes those stand for: the column, and the ruler's 8px above its 15px row.
        expect(well.querySelector('[data-row-name]')?.parentElement).toHaveClass('w-[108px]');
        expect(screen.getByTestId('toaster-step-header')).toHaveClass('pt-2');
        expect(screen.getByTestId('toaster-step-ruler')).toHaveClass('h-[15px]');
    });

    it("has 1px of scroll padding right and below, clear of the frame's line", () => {
        renderPanel();

        expect(screen.getByRole('region', { name: 'Pattern steps' })).toHaveClass('scroll-pr-px', 'scroll-pb-px');
    });

    it('follows the playhead in the step readout and the ruler', () => {
        renderPanel();
        act(() => writeRecord({ isPlaying: true, currentStep: 0 }));

        act(() => writeRecord({ currentStep: 3 }));

        expect(screen.getByTestId('toaster-step-readout')).toHaveTextContent('Step4');
        expect(screen.getByTestId('toaster-ruler-step-3')).toHaveAttribute('aria-current', 'step');
        expect(screen.getByRole('button', { name: 'Stop' })).toHaveAttribute('aria-pressed', 'true');
    });

    it('draws no lamp on the Play key, stopped or playing', () => {
        renderPanel();
        expect(screen.getByRole('button', { name: 'Play' })).not.toHaveClass('daw-lamp');

        act(() => writeRecord({ isPlaying: true, currentStep: 0 }));

        expect(screen.getByRole('button', { name: 'Stop' })).not.toHaveClass('daw-lamp');
    });

    it.each([-1, 16, 20])('shows no step number while step index %i is outside a 16-step pattern', (currentStep) => {
        renderPanel();

        act(() => writeRecord({ isPlaying: true, currentStep }));

        expect(screen.getByTestId('toaster-step-readout')).toHaveTextContent('Step—');
    });

    it('shows no step number when there is no active pattern', () => {
        renderPanel();

        act(() => updateKit(DEVICE_ID, { patterns: [] }));

        expect(screen.getByTestId('toaster-step-readout')).toHaveTextContent('Step—');
    });

    it.each([
        [0, 'C'],
        [-0.25, 'L25'],
        [1, 'R100'],
    ])('reads a pan of %f as %s, the way the mixer writes it', (pan, text) => {
        renderPanel();
        const { pads } = createDefaultKit();

        act(() => updateKit(DEVICE_ID, { pads: pads.map((pad) => ({ ...pad, pan })) }));

        expect(screen.getByRole('slider', { name: 'Pan' })).toHaveAttribute('aria-valuetext', text);
    });

    it.each([
        ['ArrowUp', 0.01],
        ['ArrowDown', -0.01],
    ])('leaves the centre of Pan by one step on %s', (key, pan) => {
        renderPanel();

        fireEvent.keyDown(screen.getByRole('slider', { name: 'Pan' }), { key });

        expect(mocks.setToasterPadParam).toHaveBeenCalledWith(DEVICE_ID, 0, 'pan', pan);
    });

    it('lets a short drag leave the centre of Pan', () => {
        renderPanel();
        const knob = screen.getByRole('slider', { name: 'Pan' });

        fireEvent.pointerDown(knob, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(knob, { pointerId: 1, clientY: 98, buttons: 1 });
        fireEvent.pointerUp(knob, { pointerId: 1 });

        const [, , , pan] = mocks.setToasterPadParam.mock.lastCall ?? [];
        expect(pan).toBeGreaterThan(0);
    });

    it.each([
        ['Hit', 'decay'],
        ['Tone', 'tone'],
        ['Level', 'volume'],
        ['Pan', 'pan'],
        ['Bright', 'filterCutoff'],
    ])('writes a keyboard step on %s to the pad field', (name, field) => {
        renderPanel();
        const knob = within(screen.getByRole('region', { name: 'Selected pad' })).getByRole('slider', { name });

        fireEvent.keyDown(knob, { key: 'Home' });

        expect(mocks.setToasterPadParam).toHaveBeenCalledWith(DEVICE_ID, 0, field, expect.any(Number));
    });
});
