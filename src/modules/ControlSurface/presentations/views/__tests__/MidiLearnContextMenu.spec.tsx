import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    defaultMidiLearnState,
    midiLearnStore,
    type MidiLearnState,
    type MidiMapping,
} from '../../../stores/midiLearnStore';
import { MidiLearnContextMenu } from '../MidiLearnContextMenu';

const commandMocks = vi.hoisted(() => ({
    dispatch: vi.fn((_action: unknown) => Promise.resolve()),
    dispatchBatch: vi.fn((_actions: unknown, _options?: unknown) => Promise.resolve()),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Command/useCases')>();
    return {
        ...actual,
        executeUserAppAction: commandMocks.dispatch,
        executeUserAppActionBatch: commandMocks.dispatchBatch,
    };
});

const platform = vi.hoisted(() => ({ hasMidiInput: true, isMac: false, reason: 'No MIDI input in this browser.' }));

vi.mock('#/utils/platformCapabilities', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/utils/platformCapabilities')>();
    const withoutInput = [{ feature: 'midi-input', reason: 'api-absent', message: platform.reason }];
    return {
        ...actual,
        getPlatformCapabilities: () => {
            if (platform.hasMidiInput) {
                return { ...actual.getPlatformCapabilities(), hasMidiInput: true, degradations: [] };
            }
            return { ...actual.getPlatformCapabilities(), hasMidiInput: false, degradations: withoutInput };
        },
        isMacPlatform: () => platform.isMac,
    };
});

const gainMapping: MidiMapping = {
    id: 'gain-map',
    channel: 1,
    cc: 74,
    targetType: 'trackGain',
    trackId: 'track-1',
    minValue: 0,
    maxValue: 1,
};

const cc71Mapping: MidiMapping = {
    id: 'cc-71',
    channel: 0,
    cc: 71,
    targetType: 'trackGain',
    trackId: 'track-1',
    minValue: 0,
    maxValue: 1,
};

const cc72Mapping: MidiMapping = {
    id: 'cc-72',
    channel: 0,
    cc: 72,
    targetType: 'trackGain',
    trackId: 'track-1',
    minValue: 0,
    maxValue: 1,
};

const cc73Mapping: MidiMapping = {
    id: 'cc-73',
    channel: 0,
    cc: 73,
    targetType: 'trackGain',
    trackId: 'track-1',
    minValue: 0,
    maxValue: 1,
};

const otherTargetMapping: MidiMapping = {
    id: 'other',
    channel: 2,
    cc: 90,
    targetType: 'trackPan',
    trackId: 'track-1',
    minValue: -50,
    maxValue: 50,
};

const { dispatch, dispatchBatch } = commandMocks;

function setLearnState(overrides: Partial<MidiLearnState>): void {
    act(() => midiLearnStore.set({ ...defaultMidiLearnState, ...overrides }));
}

function renderControl(): void {
    render(
        <MidiLearnContextMenu targetType="trackGain" trackId="track-1" label="Keys volume">
            {({ describedBy, mappingStatus }) => (
                <>
                    <div
                        role="spinbutton"
                        tabIndex={0}
                        aria-label="Keys volume"
                        aria-valuenow={0}
                        aria-describedby={describedBy}
                    >
                        <span>Volume</span>
                    </div>
                    <input aria-label="Typed level" />
                    {mappingStatus}
                </>
            )}
        </MidiLearnContextMenu>
    );
}

const control = (): HTMLElement => screen.getByRole('spinbutton', { name: 'Keys volume' });
const item = (name: string): HTMLElement => screen.getByRole('menuitem', { name });

describe('MidiLearnContextMenu', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers();
        platform.hasMidiInput = true;
        platform.isMac = false;
        setLearnState({});
    });

    afterEach(() => {
        vi.clearAllTimers();
        vi.useRealTimers();
    });

    it('shows no mapping text, and describes its menu without renaming the control', () => {
        renderControl();

        expect(screen.queryByRole('status')).not.toBeInTheDocument();
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(control()).toHaveAccessibleDescription('MIDI Learn menu: right-click or press Shift+F10.');
    });

    it('arms the target from a right-click, hands focus back and says it is listening', () => {
        renderControl();

        expect(fireEvent.contextMenu(screen.getByText('Volume'))).toBe(false);
        expect(screen.getByRole('menu', { name: 'Keys volume MIDI Learn' })).toBeInTheDocument();
        fireEvent.click(item('MIDI Learn'));

        expect(midiLearnStore.value?.isLearning).toBe(true);
        expect(midiLearnStore.value?.learningTarget).toEqual({ targetType: 'trackGain', trackId: 'track-1' });
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(control()).toHaveFocus();
        expect(screen.getByRole('status', { name: 'Keys volume MIDI Learn: Listening…' })).toHaveTextContent(
            'Listening…'
        );
        expect(control()).toHaveAccessibleDescription(/Listening…/);
    });

    it.each([
        { key: 'F10', shiftKey: true },
        { key: 'ContextMenu', shiftKey: false },
    ])('opens from the keyboard on $key, and Escape returns focus to the control', (press) => {
        renderControl();
        act(() => control().focus());

        expect(fireEvent.keyDown(control(), press)).toBe(false);
        expect(item('MIDI Learn')).toHaveFocus();

        fireEvent.keyDown(item('MIDI Learn'), { key: 'Escape' });

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(control()).toHaveFocus();
        expect(midiLearnStore.value?.isLearning).toBe(false);
    });

    it('leaves F10 without Shift alone', () => {
        renderControl();

        expect(fireEvent.keyDown(control(), { key: 'F10' })).toBe(true);
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('offers to stop while it is listening', () => {
        renderControl();
        setLearnState({ isLearning: true, learningTarget: { targetType: 'trackGain', trackId: 'track-1' } });

        fireEvent.contextMenu(control());
        expect(screen.queryByRole('menuitem', { name: 'MIDI Learn' })).not.toBeInTheDocument();
        fireEvent.click(item('Stop MIDI Learn'));

        expect(midiLearnStore.value?.isLearning).toBe(false);
        expect(screen.queryByRole('status')).not.toBeInTheDocument();
        expect(control()).toHaveFocus();
    });

    it('shows a mapping made after it was drawn, and removes it from the menu', () => {
        renderControl();
        setLearnState({ mappings: [gainMapping] });

        expect(screen.getByRole('status', { name: 'Keys volume MIDI CC 74, channel 2' })).toHaveTextContent('CC 74');
        expect(control()).toHaveAccessibleDescription(/CC 74/);

        fireEvent.contextMenu(control());
        expect(item('MIDI Learn')).toBeEnabled();
        expect(screen.queryByRole('menuitem', { name: 'Remove all' })).not.toBeInTheDocument();
        fireEvent.click(item('Remove MIDI CC 74 (ch 2)'));

        expect(dispatch).toHaveBeenCalledExactlyOnceWith({
            type: 'removeMidiMapping',
            payload: { mappingId: 'gain-map' },
        });
        expect(control()).toHaveFocus();
    });

    it('discloses every mapping on a target, removes an individual mapping by id, and offers Remove all', () => {
        renderControl();
        setLearnState({ mappings: [cc71Mapping, otherTargetMapping, cc72Mapping] });

        expect(
            screen.getByRole('status', {
                name: 'Keys volume 2 controls: MIDI CC 71, channel 1; MIDI CC 72, channel 1',
            })
        ).toHaveTextContent('2 controls');
        expect(control()).toHaveAccessibleDescription(/2 controls: MIDI CC 71, channel 1; MIDI CC 72, channel 1/);

        fireEvent.contextMenu(control());
        expect(item('Remove MIDI CC 71 (ch 1)')).toBeInTheDocument();
        expect(item('Remove MIDI CC 72 (ch 1)')).toBeInTheDocument();
        expect(item('Remove all')).toBeInTheDocument();
        expect(screen.queryByRole('menuitem', { name: /CC 90/ })).not.toBeInTheDocument();

        fireEvent.click(item('Remove MIDI CC 72 (ch 1)'));
        expect(dispatch).toHaveBeenCalledExactlyOnceWith({
            type: 'removeMidiMapping',
            payload: { mappingId: 'cc-72' },
        });
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(control()).toHaveFocus();

        fireEvent.contextMenu(control());
        fireEvent.click(item('Remove all'));
        expect(dispatchBatch).toHaveBeenCalledExactlyOnceWith(
            [
                { type: 'removeMidiMapping', payload: { mappingId: 'cc-71' } },
                { type: 'removeMidiMapping', payload: { mappingId: 'cc-72' } },
            ],
            { groupLabel: 'Remove MIDI mappings' }
        );
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(control()).toHaveFocus();
    });

    it('updates the open menu immediately when mappings mutate and removes by live mapping id', () => {
        renderControl();
        setLearnState({ mappings: [cc71Mapping, cc72Mapping] });

        fireEvent.contextMenu(control());
        expect(item('Remove MIDI CC 71 (ch 1)')).toBeInTheDocument();

        setLearnState({ mappings: [cc72Mapping, cc73Mapping] });
        expect(screen.queryByRole('menuitem', { name: 'Remove MIDI CC 71 (ch 1)' })).not.toBeInTheDocument();
        expect(item('Remove MIDI CC 73 (ch 1)')).toBeInTheDocument();

        fireEvent.click(item('Remove MIDI CC 72 (ch 1)'));
        expect(dispatch).toHaveBeenCalledExactlyOnceWith({
            type: 'removeMidiMapping',
            payload: { mappingId: 'cc-72' },
        });

        fireEvent.contextMenu(control());
        fireEvent.click(item('Remove all'));
        expect(dispatchBatch).toHaveBeenCalledExactlyOnceWith(
            [
                { type: 'removeMidiMapping', payload: { mappingId: 'cc-72' } },
                { type: 'removeMidiMapping', payload: { mappingId: 'cc-73' } },
            ],
            { groupLabel: 'Remove MIDI mappings' }
        );
    });

    it('restores focus inside the menu when Remove all unmounts under focus', () => {
        renderControl();
        setLearnState({ mappings: [cc71Mapping, cc72Mapping] });

        fireEvent.contextMenu(control());
        act(() => item('Remove all').focus());
        expect(item('Remove all')).toHaveFocus();

        setLearnState({ mappings: [cc72Mapping] });
        expect(screen.queryByRole('menuitem', { name: 'Remove all' })).not.toBeInTheDocument();
        expect(item('MIDI Learn')).toHaveFocus();
    });

    it('restores focus to the next enabled item when no MIDI input is available and the focused item unmounts', () => {
        platform.hasMidiInput = false;
        setLearnState({ mappings: [cc71Mapping, cc72Mapping] });
        renderControl();

        fireEvent.contextMenu(control());
        act(() => item('Remove MIDI CC 71 (ch 1)').focus());
        expect(item('Remove MIDI CC 71 (ch 1)')).toHaveFocus();

        setLearnState({ mappings: [cc72Mapping] });
        expect(screen.queryByRole('menuitem', { name: 'Remove MIDI CC 71 (ch 1)' })).not.toBeInTheDocument();
        expect(item('Remove MIDI CC 72 (ch 1)')).toHaveFocus();
    });

    it("shows nothing for another control's or another track's learn and mapping", () => {
        renderControl();
        setLearnState({
            mappings: [
                { ...gainMapping, id: 'pan-map', targetType: 'trackPan' },
                { ...gainMapping, id: 'other-map', trackId: 'track-2' },
            ],
            isLearning: true,
            learningTarget: { targetType: 'trackPan', trackId: 'track-1' },
        });

        expect(screen.queryByRole('status')).not.toBeInTheDocument();
        fireEvent.contextMenu(control());
        expect(item('MIDI Learn')).toBeEnabled();
        expect(screen.queryByRole('menuitem', { name: /^Remove/ })).not.toBeInTheDocument();
    });

    it('with no MIDI input, makes MIDI Learn unavailable and says why', () => {
        platform.hasMidiInput = false;
        renderControl();

        fireEvent.contextMenu(control());

        const menu = screen.getByRole('menu');
        expect(item('MIDI Learn')).toBeDisabled();
        expect(item('MIDI Learn')).toHaveAccessibleDescription(platform.reason);
        expect(menu).toHaveAccessibleDescription(platform.reason);
        expect(screen.getByText(platform.reason)).toBeInTheDocument();
        expect(menu).toHaveFocus();

        fireEvent.click(item('MIDI Learn'));
        expect(midiLearnStore.value?.isLearning).toBe(false);

        fireEvent.keyDown(menu, { key: 'Escape' });
        expect(control()).toHaveFocus();
    });

    it('with no MIDI input, still removes a mapping', () => {
        platform.hasMidiInput = false;
        setLearnState({ mappings: [gainMapping] });
        renderControl();

        fireEvent.contextMenu(control());
        fireEvent.click(item('Remove MIDI CC 74 (ch 2)'));

        expect(dispatch).toHaveBeenCalledExactlyOnceWith({
            type: 'removeMidiMapping',
            payload: { mappingId: 'gain-map' },
        });
    });

    it('with no MIDI input and multiple mappings, still removes an individual mapping and offers Remove all', () => {
        platform.hasMidiInput = false;
        setLearnState({ mappings: [cc71Mapping, cc72Mapping] });
        renderControl();

        fireEvent.contextMenu(control());
        expect(item('Remove all')).toBeInTheDocument();
        fireEvent.click(item('Remove MIDI CC 71 (ch 1)'));

        expect(dispatch).toHaveBeenCalledExactlyOnceWith({
            type: 'removeMidiMapping',
            payload: { mappingId: 'cc-71' },
        });
    });

    it("keeps a right press, and a Mac's Ctrl press, from moving the level", () => {
        renderControl();

        expect(fireEvent.pointerDown(control(), { button: 2 })).toBe(false);
        expect(fireEvent.pointerDown(control(), { button: 0 })).toBe(true);
        expect(fireEvent.pointerDown(control(), { button: 0, ctrlKey: true })).toBe(true);

        platform.isMac = true;
        expect(fireEvent.pointerDown(control(), { button: 0, ctrlKey: true })).toBe(false);
    });

    it("leaves a typed value's field to the browser's own menu", () => {
        renderControl();
        const field = screen.getByRole('textbox', { name: 'Typed level' });

        expect(fireEvent.pointerDown(field, { button: 2 })).toBe(true);
        expect(fireEvent.contextMenu(field)).toBe(true);
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });
});
