import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { shortcutStore, type ShortcutDefinition } from '#/modules/CommandInterface/stores';
import { confirmUser } from '#/utils/Notification/confirmUser';

import { ShortcutsSection } from '../ShortcutsSection';

vi.mock('#/utils/Notification/confirmUser', () => ({
    confirmUser: vi.fn(),
}));

function definition(
    id: string,
    label: string,
    defaultKeys: string[],
    category: ShortcutDefinition['category'] = 'transport'
): ShortcutDefinition {
    return { id, label, category, defaultKeys, action: { type: 'callback', id } };
}

const DEFINITIONS: ShortcutDefinition[] = [
    definition('transport.togglePlayback', 'Toggle Playback', ['Space'], 'transport'),
    definition('transport.toggleMetronome', 'Toggle Metronome', ['m'], 'transport'),
    definition('transport.toggleLoop', 'Toggle Loop', ['l'], 'transport'),
    definition('transport.stopPlayback', 'Stop Playback / Clear Selection', ['Escape', 'Enter'], 'transport'),
    definition('transport.nextSection', 'Next Section', [], 'transport'),
    definition('view.toggleMixer', 'Toggle Mixer', ['mod+m', 'alt+m'], 'view'),
    definition('editing.undo', 'Undo', ['mod+z'], 'editing'),
    definition('editing.copyClip', 'Copy', ['mod+c'], 'editing'),
    definition('workflow.saveProject', 'Save Project', ['mod+s'], 'workflow'),
    definition('loopStation.pad.r0c0.play', 'Loop Station: Play row 1 col 1', ['1'], 'transport'),
    definition('loopStation.pad.r0c0.record', 'Loop Station: Record row 1 col 1', ['shift+1'], 'transport'),
];

function setCustomMappings(customMappings: Record<string, string[]>): void {
    act(() => {
        shortcutStore.set({ definitions: DEFINITIONS, customMappings });
    });
}

function shortcutRowButton(label: string): HTMLElement {
    return screen.getByRole('button', { name: new RegExp(`^${label}`) });
}

function startCapture(label: string): void {
    fireEvent.click(shortcutRowButton(label));
}

async function captureEnded(): Promise<void> {
    await vi.waitFor(() => {
        expect(screen.queryByRole('status')).not.toBeInTheDocument();
    });
}

describe('ShortcutsSection', () => {
    beforeEach(() => {
        vi.mocked(confirmUser).mockReset();
        setCustomMappings({});
    });

    afterEach(() => {
        cleanup();
    });

    it('places Transport and View in the left column and Editing and Workflow in the right column', () => {
        render(<ShortcutsSection />);

        expect(screen.getByText('Keyboard Shortcuts')).toBeInTheDocument();
        const transportHeading = screen.getByRole('heading', { name: 'Transport' });
        const viewHeading = screen.getByRole('heading', { name: 'View' });
        const editingHeading = screen.getByRole('heading', { name: 'Editing' });
        const workflowHeading = screen.getByRole('heading', { name: 'Workflow' });

        const leftColumn = transportHeading.closest('section')?.parentElement;
        const rightColumn = editingHeading.closest('section')?.parentElement;

        expect(leftColumn).toContainElement(viewHeading);
        expect(leftColumn).not.toContainElement(editingHeading);
        expect(rightColumn).toContainElement(workflowHeading);
        expect(rightColumn).not.toContainElement(transportHeading);
    });

    it('renders multiple bindings separated by / and empty bindings as Unassigned', () => {
        render(<ShortcutsSection />);

        const stopRow = shortcutRowButton('Stop Playback / Clear Selection');
        expect(stopRow).toHaveTextContent('Esc');
        expect(stopRow).toHaveTextContent('/');
        expect(stopRow).toHaveTextContent('⏎');
        expect(shortcutRowButton('Next Section')).toHaveTextContent('Unassigned');
    });

    it('clears every custom mapping on `Reset to Defaults`', () => {
        setCustomMappings({ 'editing.undo': ['mod+y'] });
        render(<ShortcutsSection />);

        fireEvent.click(screen.getByRole('button', { name: 'Reset to Defaults' }));

        expect(shortcutStore.value?.customMappings).toStrictEqual({});
        expect(shortcutRowButton('Undo')).toHaveTextContent('⌘ Z');
    });

    it('renders a combo with the shared keycap labels', () => {
        setCustomMappings({ 'editing.undo': ['mod+Backspace'] });
        render(<ShortcutsSection />);

        expect(shortcutRowButton('Undo')).toHaveTextContent('⌘ ⌫');
    });

    it('shows inline listening status without a binding dialog and cancels from the Cancel button', () => {
        render(<ShortcutsSection />);
        startCapture('Toggle Metronome');

        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(screen.getByRole('status')).toHaveTextContent('Press keys…');

        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

        expect(screen.queryByRole('status')).not.toBeInTheDocument();
        expect(shortcutStore.value?.customMappings).toStrictEqual({});
        expect(shortcutRowButton('Toggle Metronome')).toHaveTextContent('M');
    });

    it('stores alt+d when capturing macOS Option+D, which reports ∂', () => {
        render(<ShortcutsSection />);
        startCapture('Toggle Metronome');
        expect(screen.getByRole('status')).toHaveTextContent('Press keys…');

        fireEvent.keyDown(window, { key: '∂', code: 'KeyD', altKey: true });

        expect(shortcutStore.value?.customMappings).toStrictEqual({ 'transport.toggleMetronome': ['alt+d'] });
        expect(confirmUser).not.toHaveBeenCalled();
    });

    it('ends the capture on Escape without binding anything', () => {
        render(<ShortcutsSection />);
        startCapture('Toggle Metronome');
        expect(screen.getByRole('status')).toHaveTextContent('Press keys…');

        fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' });

        expect(screen.queryByRole('status')).not.toBeInTheDocument();
        expect(shortcutStore.value?.customMappings).toStrictEqual({});
        expect(shortcutRowButton('Toggle Metronome')).toHaveTextContent('M');
    });

    it('shows the captured combo inline while awaiting reassignment and moves the key on confirm', async () => {
        let answer: (reassign: boolean) => void = () => undefined;
        vi.mocked(confirmUser).mockReturnValue(
            new Promise((resolve) => {
                answer = resolve;
            })
        );
        render(<ShortcutsSection />);
        startCapture('Toggle Metronome');

        fireEvent.keyDown(window, { key: 'l', code: 'KeyL' });

        expect(confirmUser).toHaveBeenCalledWith(
            expect.objectContaining({ message: 'L is assigned to Toggle Loop. Reassign it to Toggle Metronome?' })
        );
        expect(screen.getByRole('status')).toHaveTextContent('L');

        // The inline status stays open on the pending prompt and no longer binds keys.
        fireEvent.keyDown(window, { key: 'Enter', code: 'Enter' });
        expect(screen.getByRole('status')).toHaveTextContent('L');
        expect(confirmUser).toHaveBeenCalledTimes(1);

        answer(true);
        await captureEnded();
        expect(shortcutStore.value?.customMappings).toStrictEqual({
            'transport.toggleMetronome': ['l'],
            'transport.toggleLoop': [],
        });
        expect(shortcutRowButton('Toggle Metronome')).toHaveTextContent('L');
        expect(shortcutRowButton('Toggle Loop')).toHaveTextContent('Unassigned');
    });

    it('renders Loop Station pads in a dedicated 8-column grid separate from Transport', () => {
        render(<ShortcutsSection />);

        const transportSection = screen.getByRole('heading', { name: 'Transport' }).closest('section');
        const loopStationSection = screen.getByRole('heading', { name: 'Loop Station' }).closest('section');

        expect(transportSection).not.toBeNull();
        expect(loopStationSection).not.toBeNull();
        if (!transportSection || !loopStationSection) {
            throw new TypeError('expected Transport and Loop Station sections');
        }
        expect(within(transportSection).queryByText(/Loop Station/)).not.toBeInTheDocument();
        for (let col = 1; col <= 8; col += 1) {
            expect(within(loopStationSection).getByText(`Col ${col}`)).toBeInTheDocument();
        }
        expect(within(loopStationSection).getByText('Row 1')).toBeInTheDocument();
        expect(
            within(loopStationSection).getByRole('button', { name: 'Loop Station: Play row 1 col 1, 1' })
        ).toHaveTextContent('1');
        expect(
            within(loopStationSection).getByRole('button', { name: 'Loop Station: Record row 1 col 1, ⇧ 1' })
        ).toHaveTextContent('⇧ 1');
        expect(within(loopStationSection).getByText('Left key plays, right key records.')).toBeInTheDocument();
    });

    it('cancels Loop Station pad listening when Cancel is clicked', () => {
        render(<ShortcutsSection />);

        fireEvent.click(screen.getByRole('button', { name: 'Loop Station: Record row 1 col 1, ⇧ 1' }));
        expect(screen.getByRole('status')).toHaveTextContent('Press keys…');
        expect(screen.queryByText('Left key plays, right key records.')).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(screen.queryByRole('status')).not.toBeInTheDocument();
        expect(screen.getByText('Left key plays, right key records.')).toBeInTheDocument();
    });

    it('asks before moving a global key onto a Loop Station play pad, and unbinds the global on confirm', async () => {
        vi.mocked(confirmUser).mockResolvedValue(true);
        render(<ShortcutsSection />);

        fireEvent.click(screen.getByRole('button', { name: 'Loop Station: Play row 1 col 1, 1' }));
        expect(screen.getByRole('status')).toHaveTextContent('Press keys…');

        fireEvent.keyDown(window, { key: 'c', code: 'KeyC', metaKey: true });

        expect(confirmUser).toHaveBeenCalledWith(
            expect.objectContaining({
                message: '⌘ C is assigned to Copy. Reassign it to Loop Station: Play row 1 col 1?',
            })
        );
        expect(screen.getByRole('status')).toHaveTextContent('⌘ C');

        await captureEnded();
        expect(shortcutStore.value?.customMappings).toStrictEqual({
            'loopStation.pad.r0c0.play': ['mod+c'],
            'editing.copyClip': [],
        });
        expect(shortcutRowButton('Copy')).toHaveTextContent('Unassigned');
    });

    it('leaves both commands unchanged when the reassignment is cancelled', async () => {
        vi.mocked(confirmUser).mockResolvedValue(false);
        render(<ShortcutsSection />);
        startCapture('Toggle Metronome');

        fireEvent.keyDown(window, { key: 'l', code: 'KeyL' });

        expect(confirmUser).toHaveBeenCalledTimes(1);
        await captureEnded();
        expect(shortcutStore.value?.customMappings).toStrictEqual({});
        expect(shortcutRowButton('Toggle Metronome')).toHaveTextContent('M');
        expect(shortcutRowButton('Toggle Loop')).toHaveTextContent('L');
    });
});
