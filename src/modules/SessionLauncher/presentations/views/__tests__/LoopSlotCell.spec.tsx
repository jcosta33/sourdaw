import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { type CaptureAvailability } from '../../helpers/describeLoopSlotCell';
import { LoopSlotCell } from '../LoopSlotCell';

import type { LoopSlot } from '../../../stores/loopStationStore';

const mocks = vi.hoisted(() => ({
    clearSlot: vi.fn(),
    createSlot: vi.fn(),
    executeUserAppAction: vi.fn(),
    setSlotOverdubFeedback: vi.fn(),
    stopSlot: vi.fn(),
    triggerSlot: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: mocks.executeUserAppAction,
}));
vi.mock('#/modules/Transport/stores', () => ({ playheadPositionRef: { current: 0 } }));
vi.mock('../../../useCases/loopStation/createSlotPlaybackProgressReader', () => ({
    createSlotPlaybackProgressReader: () => null,
}));
vi.mock('../../hooks/useLoopSoundPath', () => ({ useLoopSoundPath: () => null }));
vi.mock('../../../useCases/loopStation/clearSlot', () => ({ clearSlot: mocks.clearSlot }));
vi.mock('../../../useCases/loopStation/createSlot', () => ({ createSlot: mocks.createSlot }));
vi.mock('../../../useCases/loopStation/setSlotOverdubFeedback', () => ({
    setSlotOverdubFeedback: mocks.setSlotOverdubFeedback,
}));
vi.mock('../../../useCases/loopStation/stopSlot', () => ({ stopSlot: mocks.stopSlot }));
vi.mock('../../../useCases/loopStation/triggerSlot', () => ({ triggerSlot: mocks.triggerSlot }));

const layer = { id: 'layer', layerIndex: 0, recordedAt: '', muted: false, volume: 1 };

function slotWith(overrides: Partial<LoopSlot> = {}): LoopSlot {
    return {
        id: 'slot-1',
        trackId: 't1',
        row: 0,
        column: 0,
        state: 'stopped',
        lengthBeats: 4,
        layers: [layer],
        loopCount: 0,
        volume: 1,
        quantize: true,
        fadeBeats: 0,
        ...overrides,
    };
}

function cell(
    slot: LoopSlot | undefined,
    captureAvailability: CaptureAvailability = 'ready',
    padKey: { label: string; ariaKeyShortcuts: string } | null = null
) {
    return (
        <TooltipProvider>
            <button type="button">Elsewhere</button>
            <LoopSlotCell
                trackId="t1"
                trackName="Drums"
                takesNewSlot
                captureAvailability={captureAvailability}
                row={0}
                slot={slot}
                padKey={padKey}
                numerator={4}
                beatsPerBar={4}
                discretePlayheadPosition={0}
            />
        </TooltipProvider>
    );
}

const group = () => screen.getByRole('group', { name: 'Slot 1 on Drums' });
const undoKey = () => screen.getByRole('button', { name: 'Undo last layer on slot 1 for Drums' });
const moreKey = () => screen.getByRole('button', { name: 'More actions for slot 1 on Drums' });
const feedbackSlider = () => screen.getByRole('slider', { name: 'Overdub feedback for Drums, slot 1' });

function focus(element: HTMLElement): void {
    act(() => element.focus());
}

describe('LoopSlotCell', () => {
    beforeEach(() => {
        mocks.clearSlot.mockResolvedValue(undefined);
        mocks.createSlot.mockResolvedValue(undefined);
        mocks.executeUserAppAction.mockResolvedValue(undefined);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.clearAllMocks();
    });

    it('is the same element before and after its slot exists, and keeps the focus New slot gave it', () => {
        const view = render(cell(undefined));
        const before = group();
        const create = screen.getByRole('button', { name: 'New slot, row 1 on Drums' });
        expect(create).toHaveTextContent('New slot');
        focus(create);

        fireEvent.click(create);

        expect(mocks.createSlot).toHaveBeenCalledExactlyOnceWith('t1', 0, 0);
        expect(before).toHaveFocus();
        view.rerender(cell(slotWith({ state: 'empty', layers: [], lengthBeats: 0 })));
        expect(group()).toBe(before);
        expect(before).toHaveFocus();
    });

    it('draws an empty slot with a disabled Play and no Undo or More', () => {
        render(cell(slotWith({ state: 'empty', layers: [], lengthBeats: 0 })));

        expect(screen.getByRole('button', { name: 'Play slot 1 on Drums' })).toBeDisabled();
        expect(screen.queryByRole('button', { name: /undo last layer/i })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /more actions/i })).not.toBeInTheDocument();
    });

    it('plays from a stopped slot and stops a playing one with the same key', () => {
        const view = render(cell(slotWith()));
        const disc = screen.getByRole('button', { name: 'Play slot 1 on Drums' });
        fireEvent.click(disc);
        expect(mocks.triggerSlot).toHaveBeenCalledExactlyOnceWith('slot-1');

        view.rerender(cell(slotWith({ state: 'playing' })));
        expect(screen.getByRole('button', { name: 'Stop slot 1 on Drums' })).toBe(disc);
        fireEvent.click(disc);
        expect(mocks.stopSlot).toHaveBeenCalledExactlyOnceWith('slot-1');
    });

    it.each([
        { from: 'playing', to: 'stopped', verb: 'Stop', first: mocks.stopSlot, second: mocks.triggerSlot },
        { from: 'stopped', to: 'playing', verb: 'Play', first: mocks.triggerSlot, second: mocks.stopSlot },
    ] as const)('presses $verb once on a double click', ({ from, to, verb, first, second }) => {
        const view = render(cell(slotWith({ state: from })));
        const disc = screen.getByRole('button', { name: `${verb} slot 1 on Drums` });

        fireEvent.click(disc, { detail: 1 });
        view.rerender(cell(slotWith({ state: to })));
        fireEvent.click(disc, { detail: 2 });

        expect(first).toHaveBeenCalledExactlyOnceWith('slot-1');
        expect(second).not.toHaveBeenCalled();
    });

    it('takes two separate single clicks on the disc as two presses', () => {
        const view = render(cell(slotWith({ state: 'playing' })));
        const disc = screen.getByRole('button', { name: 'Stop slot 1 on Drums' });

        fireEvent.click(disc, { detail: 1 });
        view.rerender(cell(slotWith()));
        fireEvent.click(disc, { detail: 1 });

        expect(mocks.stopSlot).toHaveBeenCalledExactlyOnceWith('slot-1');
        expect(mocks.triggerSlot).toHaveBeenCalledExactlyOnceWith('slot-1');
    });

    it.each(['Enter', ' '])('refuses the repeats of a held %j on the disc, and no other key’s', (key) => {
        render(cell(slotWith()));
        const disc = screen.getByRole('button', { name: 'Play slot 1 on Drums' });

        expect(fireEvent.keyDown(disc, { key })).toBe(true);
        expect(fireEvent.keyDown(disc, { key, repeat: true })).toBe(false);
        expect(fireEvent.keyDown(disc, { key: 'Tab', repeat: true })).toBe(true);
    });

    it('offers Stop in the menu of a ready slot, whose disc plays', () => {
        render(cell(slotWith({ state: 'ready' })));
        expect(screen.getByRole('button', { name: 'Play slot 1 on Drums' })).toBeEnabled();
        fireEvent.click(moreKey());

        fireEvent.click(screen.getByRole('button', { name: 'Stop slot 1 on Drums' }));

        expect(mocks.stopSlot).toHaveBeenCalledExactlyOnceWith('slot-1');
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('offers no Stop row once the slot is stopped', () => {
        render(cell(slotWith()));
        fireEvent.click(moreKey());

        expect(screen.queryByRole('button', { name: 'Stop slot 1 on Drums' })).not.toBeInTheDocument();
    });

    it.each([
        { holder: 'a row', detail: 0, find: () => screen.getByRole('button', { name: 'Clear loop, slot 1 on Drums' }) },
        { holder: 'the menu itself', detail: 1, find: () => screen.getByRole('dialog') },
    ])('keeps focus on the cell when the slot empties while $holder has focus', ({ detail, find }) => {
        vi.useFakeTimers();
        const view = render(cell(slotWith({ state: 'recording', layers: [], lengthBeats: 0 })));
        fireEvent.click(moreKey(), { detail });
        const holderElement = find();
        // No key press or pointer press gives a row focus here, so the case tabs there.
        focus(holderElement);
        expect(holderElement).toHaveFocus();

        view.rerender(cell(slotWith({ state: 'empty', layers: [], lengthBeats: 0 })));
        act(() => {
            vi.runAllTimers();
        });

        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(group()).toHaveFocus();
    });

    it('keeps focus on the cell when the slot empties while More has focus', () => {
        const view = render(cell(slotWith({ state: 'recording', layers: [], lengthBeats: 0 })));
        focus(moreKey());

        view.rerender(cell(slotWith({ state: 'empty', layers: [], lengthBeats: 0 })));

        expect(group()).toHaveFocus();
    });

    it('takes focus when stopping a slot with nothing recorded disables the disc', () => {
        const view = render(cell(slotWith({ state: 'waiting', layers: [], lengthBeats: 0 })));
        focus(screen.getByRole('button', { name: 'Stop slot 1 on Drums' }));

        view.rerender(cell(slotWith({ state: 'empty', layers: [], lengthBeats: 0 })));

        expect(group()).toHaveFocus();
    });

    it('moves focus to the cell when Finish turns disabled under it', () => {
        const view = render(cell(slotWith({ state: 'recording', layers: [], lengthBeats: 0 })));
        focus(screen.getByRole('button', { name: 'Finish slot 1 on Drums' }));

        view.rerender(cell(slotWith({ state: 'finishing', layers: [], lengthBeats: 0 })));

        expect(group()).toHaveFocus();
    });

    it('says why a first capture cannot start, and stops saying it once the track is armed', () => {
        const slot = slotWith({ state: 'empty', layers: [], lengthBeats: 0 });
        const view = render(cell(slot, 'unarmed'));
        expect(screen.getByRole('button', { name: 'Record or overdub slot 1 on Drums' })).toBeDisabled();
        expect(screen.getByText('Arm the track to record')).toBeInTheDocument();

        view.rerender(cell(slot, 'ready'));

        expect(screen.getByRole('button', { name: 'Record or overdub slot 1 on Drums' })).toBeEnabled();
        expect(screen.queryByText('Arm the track to record')).not.toBeInTheDocument();
    });

    it('moves focus to the cell when disarming disables a focused Record key, keeping the same button node', () => {
        const slot = slotWith({ state: 'empty', layers: [], lengthBeats: 0 });
        const view = render(cell(slot, 'ready'));
        const recordKey = screen.getByRole('button', { name: 'Record or overdub slot 1 on Drums' });
        focus(recordKey);
        expect(recordKey).toHaveFocus();

        view.rerender(cell(slot, 'unarmed'));

        expect(screen.getByRole('button', { name: 'Record or overdub slot 1 on Drums' })).toBe(recordKey);
        expect(recordKey).toBeDisabled();
        expect(group()).toHaveFocus();
    });

    it('says why a first capture cannot start on a non-audio track', () => {
        const slot = slotWith({ state: 'empty', layers: [], lengthBeats: 0 });
        render(cell(slot, 'notAudio'));

        expect(screen.getByRole('button', { name: 'Record or overdub slot 1 on Drums' })).toBeDisabled();
        expect(screen.getByText('Loops record from audio tracks')).toBeInTheDocument();
        expect(screen.queryByText('Arm the track to record')).not.toBeInTheDocument();
    });

    it('ignores the second click of a double click on New slot and Record', () => {
        const view = render(cell(undefined));
        const create = screen.getByRole('button', { name: 'New slot, row 1 on Drums' });
        fireEvent.click(create, { detail: 1 });
        expect(mocks.createSlot).toHaveBeenCalledExactlyOnceWith('t1', 0, 0);

        view.rerender(cell(slotWith({ state: 'empty', layers: [], lengthBeats: 0 })));
        const recordKey = screen.getByRole('button', { name: 'Record or overdub slot 1 on Drums' });
        fireEvent.click(recordKey, { detail: 2 });
        expect(mocks.executeUserAppAction).not.toHaveBeenCalled();

        fireEvent.click(recordKey, { detail: 1 });
        fireEvent.click(recordKey, { detail: 2 });
        fireEvent.click(recordKey, { detail: 0 });
        expect(mocks.executeUserAppAction).toHaveBeenCalledTimes(2);
        expect(mocks.executeUserAppAction).toHaveBeenNthCalledWith(1, {
            type: 'toggleLoopRecord',
            payload: { slotId: 'slot-1' },
        });
        expect(mocks.executeUserAppAction).toHaveBeenNthCalledWith(2, {
            type: 'toggleLoopRecord',
            payload: { slotId: 'slot-1' },
        });
    });

    it.each(['Enter', ' '])('refuses the repeats of a held %j on the Record key, and no other key’s', (key) => {
        render(cell(slotWith({ state: 'empty', layers: [], lengthBeats: 0 })));
        const recordKey = screen.getByRole('button', { name: 'Record or overdub slot 1 on Drums' });

        expect(fireEvent.keyDown(recordKey, { key })).toBe(true);
        expect(fireEvent.keyDown(recordKey, { key, repeat: true })).toBe(false);
        expect(fireEvent.keyDown(recordKey, { key: 'Tab', repeat: true })).toBe(true);
    });

    it('moves focus to More when an Undo pressed from the keyboard goes', () => {
        const view = render(cell(slotWith()));
        focus(undoKey());
        fireEvent.click(undoKey(), { detail: 0 });

        view.rerender(cell(slotWith({ overdubHistory: 'redo' })));

        expect(screen.queryByRole('button', { name: /undo last layer/i })).not.toBeInTheDocument();
        expect(moreKey()).toHaveFocus();
    });

    it('moves focus to the cell, not to a key, when an Undo pressed with the pointer goes', () => {
        const view = render(cell(slotWith()));
        focus(undoKey());
        fireEvent.click(undoKey(), { detail: 1 });

        view.rerender(cell(slotWith({ overdubHistory: 'redo' })));

        expect(group()).toHaveFocus();
    });

    it('moves focus to More when a key once clicked with the pointer is focused again from the keyboard and goes', () => {
        const view = render(cell(slotWith()));
        focus(undoKey());
        fireEvent.click(undoKey(), { detail: 1 });
        focus(screen.getByRole('button', { name: 'Elsewhere' }));
        const undo = undoKey();
        const matches = undo.matches.bind(undo);
        vi.spyOn(undo, 'matches').mockImplementation((selectors: string) =>
            selectors === ':focus-visible' ? true : matches(selectors)
        );
        focus(undo);

        view.rerender(cell(slotWith({ overdubHistory: 'redo' })));

        expect(moreKey()).toHaveFocus();
    });

    it.each([
        { holder: 'the keyboard', isFocusVisible: true, landing: 'More', find: moreKey },
        { holder: 'no keyboard', isFocusVisible: false, landing: 'the cell', find: group },
    ])(
        'moves focus to $landing when an Undo that $holder holds goes before anything pressed it',
        ({ isFocusVisible, find }) => {
            const view = render(cell(slotWith()));
            const undo = undoKey();
            const matches = undo.matches.bind(undo);
            vi.spyOn(undo, 'matches').mockImplementation((selectors: string) =>
                selectors === ':focus-visible' ? isFocusVisible : matches(selectors)
            );
            focus(undo);

            view.rerender(cell(slotWith({ overdubHistory: 'redo' })));

            expect(find()).toHaveFocus();
        }
    );

    it('moves focus to the cell when a focused Undo goes together with More', () => {
        const view = render(cell(slotWith()));
        focus(undoKey());
        fireEvent.click(undoKey(), { detail: 0 });

        view.rerender(cell(slotWith({ state: 'empty', layers: [], lengthBeats: 0 })));

        expect(group()).toHaveFocus();
    });

    it('gives the menu itself focus when More is pressed with the pointer, so no row has it', () => {
        render(cell(slotWith()));

        fireEvent.click(moreKey(), { detail: 1 });

        const menu = screen.getByRole('dialog', { name: 'More actions for slot 1 on Drums' });
        expect(menu).toHaveFocus();
        expect(menu).not.toHaveClass('daw-sheet-focus');
    });

    // jsdom presses no button for a key, so this does what a browser does with Enter on the focused one.
    function pressEnterWhereFocusIs(): void {
        const target = document.activeElement;
        if (target !== null && fireEvent.keyDown(target, { key: 'Enter' }) && target instanceof HTMLButtonElement) {
            fireEvent.click(target, { detail: 0 });
        }
    }

    it.each<{ name: string; overrides: Partial<LoopSlot> }>([
        { name: 'a stopped slot', overrides: {} },
        { name: 'a playing slot', overrides: { state: 'playing' } },
        { name: 'a first pass', overrides: { state: 'recording', layers: [], lengthBeats: 0 } },
    ])(
        'gives the menu itself focus when More is pressed from the keyboard on $name, so a second Enter clears nothing',
        ({ overrides }) => {
            render(cell(slotWith(overrides)));
            focus(moreKey());
            pressEnterWhereFocusIs();
            const menu = screen.getByRole('dialog', { name: 'More actions for slot 1 on Drums' });

            expect(menu).toHaveFocus();
            expect(menu).toHaveClass('daw-sheet-focus');
            pressEnterWhereFocusIs();

            expect(mocks.clearSlot).not.toHaveBeenCalled();
            expect(menu).toBeInTheDocument();
            // The first Tab from the menu goes to its first tab stop.
            const firstTabStop = Array.from(menu.querySelectorAll<HTMLElement>('button, [tabindex]')).find(
                (element) => element.tabIndex >= 0 && !element.matches(':disabled')
            );
            expect(firstTabStop).toBe(screen.getByRole('button', { name: 'Clear loop, slot 1 on Drums' }));
        }
    );

    it.each<{ row: string; overrides: Partial<LoopSlot> }>([
        { row: 'Stop slot 1 on Drums', overrides: { state: 'ready' } },
        { row: 'Redo last layer on slot 1 for Drums', overrides: { overdubHistory: 'redo' } },
    ])('gives "$row" focus when More is pressed from the keyboard', ({ row, overrides }) => {
        render(cell(slotWith(overrides)));

        fireEvent.click(moreKey(), { detail: 0 });

        expect(screen.getByRole('button', { name: row })).toHaveFocus();
    });

    it.each([
        {
            name: 'a first pass',
            slot: slotWith({ state: 'recording', layers: [], lengthBeats: 0 }),
            line: 'First pass',
        },
        { name: 'a finishing overdub', slot: slotWith({ state: 'finishing' }), line: '1 layer' },
        { name: 'a stopped loop with no length', slot: slotWith({ lengthBeats: 0 }), line: '1 layer' },
    ])('puts "$line" directly under the state word for $name', ({ slot, line }) => {
        render(cell(slot));

        const next = screen.getByRole('status').nextElementSibling;

        expect(next).toHaveTextContent(line);
        expect(next).not.toHaveClass('absolute');
    });

    it('draws the small text and quiet keys of a cell in the cell’s own ink, which follows its tint', () => {
        render(cell(slotWith({ state: 'playing' })));

        expect(group()).toHaveAttribute('data-tint', 'playing');
        for (const element of [screen.getByText('1 layer').parentElement, undoKey(), moreKey()]) {
            expect(element).toHaveClass('text-(--loop-cell-ink)');
            expect(element).not.toHaveClass('text-text-tertiary');
        }
    });

    it('leaves focus alone on a re-render, and when Undo goes while something else has it', () => {
        const view = render(cell(slotWith()));
        focus(undoKey());
        view.rerender(cell(slotWith({ lengthBeats: 8 })));
        expect(undoKey()).toHaveFocus();

        const elsewhere = screen.getByRole('button', { name: 'Elsewhere' });
        focus(elsewhere);
        view.rerender(cell(slotWith({ overdubHistory: 'redo' })));

        expect(elsewhere).toHaveFocus();
    });

    it('presses More in while its menu is open and closes it after Redo', () => {
        render(cell(slotWith({ overdubHistory: 'redo' })));
        const more = moreKey();
        expect(more).toHaveAttribute('aria-expanded', 'false');
        fireEvent.click(more);
        expect(more).toHaveAttribute('aria-expanded', 'true');
        expect(screen.getByRole('dialog', { name: 'More actions for slot 1 on Drums' })).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Redo last layer on slot 1 for Drums' }));

        expect(mocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith(
            { type: 'toggleLoopRecord', payload: { slotId: 'slot-1', direction: 'redo' } },
            { skipMacroRecording: true }
        );
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('clears from the menu and leaves focus on the cell, not on More', () => {
        vi.useFakeTimers();
        render(cell(slotWith()));
        fireEvent.click(moreKey());

        fireEvent.click(screen.getByRole('button', { name: 'Clear loop, slot 1 on Drums' }));
        act(() => {
            vi.runAllTimers();
        });

        expect(mocks.clearSlot).toHaveBeenCalledExactlyOnceWith('slot-1');
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(group()).toHaveFocus();
    });

    it('offers no feedback for a slot with no layers', () => {
        render(cell(slotWith({ state: 'recording', layers: [], lengthBeats: 0 })));
        fireEvent.click(moreKey());

        expect(screen.getByRole('button', { name: 'Clear loop, slot 1 on Drums' })).toBeEnabled();
        expect(screen.queryByRole('slider')).not.toBeInTheDocument();
    });

    it('keeps a lowered feedback through closing the menu, marks and names More and overdubs with it', () => {
        const view = render(cell(slotWith({ state: 'playing' })));
        expect(screen.queryByTestId('loop-slot-feedback-lamp')).not.toBeInTheDocument();
        const more = moreKey();
        expect(more).not.toHaveAttribute('title');
        fireEvent.click(more);
        expect(feedbackSlider()).toHaveAttribute('aria-valuetext', '100%');

        fireEvent.keyDown(feedbackSlider(), { key: 'ArrowLeft' });
        expect(mocks.setSlotOverdubFeedback).toHaveBeenCalledExactlyOnceWith('slot-1', 99);
        view.rerender(cell(slotWith({ state: 'playing', overdubFeedback: 99 })));
        expect(feedbackSlider()).toHaveAttribute('aria-valuetext', '99%');
        fireEvent.click(more);
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

        expect(screen.getByTestId('loop-slot-feedback-lamp')).toBeInTheDocument();
        const lowered = screen.getByRole('button', { name: 'More actions for slot 1 on Drums, overdub feedback 99%' });
        expect(lowered).toBe(more);
        expect(more).toHaveAttribute('title', 'Overdub feedback 99%');
        fireEvent.click(screen.getByRole('button', { name: 'Record or overdub slot 1 on Drums' }));
        expect(mocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'toggleLoopRecord',
            payload: { slotId: 'slot-1', feedback: 99 },
        });

        view.rerender(cell(slotWith({ state: 'playing', overdubFeedback: undefined })));
        expect(screen.queryByTestId('loop-slot-feedback-lamp')).not.toBeInTheDocument();
        fireEvent.click(moreKey());
        expect(feedbackSlider()).toHaveAttribute('aria-valuetext', '100%');
    });

    it('draws the pad key for the eye only, and names it on the disc', () => {
        render(cell(slotWith(), 'ready', { label: '⇧ P', ariaKeyShortcuts: 'Shift+P' }));

        expect(screen.getByText('⇧ P')).toHaveAttribute('aria-hidden', 'true');
        expect(screen.getByRole('button', { name: 'Play slot 1 on Drums' })).toHaveAttribute(
            'aria-keyshortcuts',
            'Shift+P'
        );
    });

    it.each([
        { state: 'playing', verb: 'Stop', slot: slotWith({ state: 'playing' }) },
        { state: 'recording', verb: 'Stop', slot: slotWith({ state: 'recording', layers: [], lengthBeats: 0 }) },
        { state: 'empty', verb: 'Play', slot: slotWith({ state: 'empty', layers: [], lengthBeats: 0 }) },
    ])('keeps the pad letter but names no key on the disc of a $state slot', ({ verb, slot }) => {
        render(cell(slot, 'ready', { label: 'P', ariaKeyShortcuts: 'P' }));

        expect(screen.getByRole('button', { name: `${verb} slot 1 on Drums` })).not.toHaveAttribute(
            'aria-keyshortcuts'
        );
        expect(screen.getByText('P')).toBeInTheDocument();
    });

    it.each([
        { label: 'Space', ariaKeyShortcuts: 'Space' },
        { label: 'ArrowUp', ariaKeyShortcuts: 'ArrowUp' },
        { label: '⌘ ⇧ A', ariaKeyShortcuts: 'Meta+Shift+A Control+Shift+A' },
    ])('draws no corner text for $label, too long for the corner, and still names it', (padKey) => {
        const view = render(cell(slotWith(), 'ready', padKey));

        expect(view.container.querySelector('[data-pad-key]')).toBeNull();
        expect(screen.getByRole('button', { name: 'Play slot 1 on Drums' })).toHaveAttribute(
            'aria-keyshortcuts',
            padKey.ariaKeyShortcuts
        );
    });

    it('draws no pad key on a cell that has no slot', () => {
        render(cell(undefined, 'ready', { label: 'P', ariaKeyShortcuts: 'P' }));

        expect(screen.queryByText('P')).not.toBeInTheDocument();
    });

    it('reads a typed fraction of feedback as a whole percentage', () => {
        const view = render(cell(slotWith({ state: 'playing' })));
        fireEvent.click(moreKey());
        fireEvent.doubleClick(feedbackSlider());
        fireEvent.change(screen.getByRole('textbox'), { target: { value: '60.55' } });
        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });

        expect(mocks.setSlotOverdubFeedback).toHaveBeenCalledExactlyOnceWith('slot-1', 61);
        view.rerender(cell(slotWith({ state: 'playing', overdubFeedback: 61 })));
        expect(feedbackSlider()).toHaveAttribute('aria-valuetext', '61%');
        expect(
            screen.getByRole('button', { name: 'More actions for slot 1 on Drums, overdub feedback 61%' })
        ).toHaveAttribute('title', 'Overdub feedback 61%');
    });

    it('presses Finish in without announcing a toggle', () => {
        render(cell(slotWith({ state: 'overdubbing', overdubHistory: 'pending' })));
        const finish = screen.getByRole('button', { name: 'Finish slot 1 on Drums' });

        expect(finish).toHaveAttribute('data-finish');
        expect(finish).not.toHaveAttribute('aria-pressed');
    });

    it.each(['stopped', 'ready'] as const)(
        'counts a %s loop’s bars in its recordedBeatsPerBar instead of the project meter',
        (state) => {
            render(cell(slotWith({ state, lengthBeats: 12, recordedBeatsPerBar: 3 })));

            expect(group()).toHaveTextContent('4 bars');
            expect(group()).not.toHaveTextContent('3 bars');
        }
    );

    it('falls back to the project beatsPerBar for legacy slots without recordedBeatsPerBar', () => {
        render(cell(slotWith({ state: 'stopped', lengthBeats: 12, recordedBeatsPerBar: undefined })));

        expect(group()).toHaveTextContent('3 bars');
    });

    it.each([
        { lengthBeats: 8, text: '8 beats', rejected: '2 bars' },
        { lengthBeats: 13, text: '13 beats', rejected: 'bar' },
    ])(
        'displays "$text" when recordedBeatsPerBar is null (mixed meter) even if $lengthBeats beats fits project bars',
        ({ lengthBeats, text, rejected }) => {
            render(cell(slotWith({ state: 'stopped', lengthBeats, recordedBeatsPerBar: null })));

            expect(group()).toHaveTextContent(text);
            expect(group()).not.toHaveTextContent(rejected);
        }
    );
});
