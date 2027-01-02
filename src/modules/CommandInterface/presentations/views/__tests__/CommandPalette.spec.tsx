import { type ReactElement, useEffect, useRef } from 'react';

import { act, cleanup, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { createStore } from '#/infra/store/createStore';
import { useStore } from '#/infra/store/useStore';
import { defaultWorkspaceState, workspaceStore } from '#/modules/WorkspaceShell/stores';

import { CommandPalette } from '../CommandPalette';
import { searchCommands } from '../commandRegistry';

vi.mock('#/modules/AiRuntime/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AiRuntime/useCases')>()),
    submitAdmittedPromptRequest: vi.fn(),
    toggleVoiceInput: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
}));

const closeHook = vi.hoisted(() => ({ onClose: () => {} }));

vi.mock('#/modules/WorkspaceShell/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/WorkspaceShell/useCases')>()),
    closeCommandPalette: () => closeHook.onClose(),
}));

const { submitAdmittedPromptRequest, toggleVoiceInput } = await import('#/modules/AiRuntime/useCases');
const { executeUserAppAction } = await import('#/modules/Command/useCases');

describe('CommandPalette', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        workspaceStore.set({ ...defaultWorkspaceState, commandPaletteOpen: true });
        closeHook.onClose = () => {};
        vi.mocked(executeUserAppAction).mockImplementation(async (_action, options) => {
            options?.onCommitted?.();
        });
        vi.mocked(submitAdmittedPromptRequest).mockResolvedValue({ status: 'no-op', runId: 'run-1' });
    });

    afterEach(() => {
        cleanup();
        workspaceStore.set(defaultWorkspaceState);
    });

    it('exposes ARIA combobox and listbox active-descendant relationships when open', () => {
        render(<CommandPalette />);
        const commands = ['toggle-playback', 'undo'].map((id) => {
            const command = searchCommands('').find((candidate) => candidate.id === id);
            if (!command) {
                throw new Error(`Expected registered command ${id}`);
            }
            return command;
        });
        const firstCommand = commands[0];
        const secondCommand = commands[1];
        expect(firstCommand).toBeDefined();
        expect(secondCommand).toBeDefined();
        if (!firstCommand || !secondCommand) {
            throw new Error('Expected at least two registered commands');
        }

        const input = screen.getByRole('combobox');
        expect(input).toHaveAttribute('aria-autocomplete', 'list');
        expect(input).toHaveAttribute('aria-expanded', 'true');
        expect(input).toHaveAttribute('aria-haspopup', 'listbox');
        expect(input).toHaveAttribute('aria-controls', 'command-palette-listbox');
        expect(input).toHaveAttribute('aria-activedescendant', `command-palette-option-${firstCommand.id}`);

        const listbox = screen.getByRole('listbox');
        expect(listbox).toHaveAttribute('id', 'command-palette-listbox');
        expect(listbox).toHaveAttribute('aria-label', 'Commands');

        const options = screen.getAllByRole('option');
        const option0 = options[0];
        const option1 = options[1];
        expect(option0).toBeDefined();
        expect(option1).toBeDefined();
        if (!option0 || !option1) {
            throw new Error('Expected at least two command options');
        }

        expect(option0).toHaveAttribute('id', `command-palette-option-${firstCommand.id}`);
        expect(option0).toHaveAttribute('aria-selected', 'true');

        expect(option1).toHaveAttribute('id', `command-palette-option-${secondCommand.id}`);
        expect(option1).toHaveAttribute('aria-selected', 'false');
    });

    it('returns focus to the control that had it when Escape closes the palette', async () => {
        workspaceStore.set(defaultWorkspaceState);
        closeHook.onClose = () => workspaceStore.set({ ...defaultWorkspaceState, commandPaletteOpen: false });
        render(
            <>
                <button
                    type="button"
                    onClick={() => workspaceStore.set({ ...defaultWorkspaceState, commandPaletteOpen: true })}
                >
                    Undo
                </button>
                <CommandPalette />
            </>
        );
        const opener = screen.getByRole('button', { name: 'Undo' });
        opener.focus();
        fireEvent.click(opener);
        await waitFor(() => {
            expect(screen.getByRole('combobox')).toHaveFocus();
        });

        fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' });

        await waitFor(() => {
            expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
            expect(opener).toHaveFocus();
        });
    });

    it('advances selection and updates aria-activedescendant on ArrowDown keydown', () => {
        render(<CommandPalette />);
        const commands = ['toggle-playback', 'undo'].map((id) => {
            const command = searchCommands('').find((candidate) => candidate.id === id);
            if (!command) {
                throw new Error(`Expected registered command ${id}`);
            }
            return command;
        });
        const firstCommand = commands[0];
        const secondCommand = commands[1];
        expect(firstCommand).toBeDefined();
        expect(secondCommand).toBeDefined();
        if (!firstCommand || !secondCommand) {
            throw new Error('Expected at least two registered commands');
        }

        const input = screen.getByRole('combobox');
        const options = screen.getAllByRole('option');
        const option0 = options[0];
        const option1 = options[1];
        expect(option0).toBeDefined();
        expect(option1).toBeDefined();
        if (!option0 || !option1) {
            throw new Error('Expected at least two command options');
        }

        expect(input).toHaveAttribute('aria-activedescendant', `command-palette-option-${firstCommand.id}`);
        expect(option0).toHaveAttribute('aria-selected', 'true');
        expect(option1).toHaveAttribute('aria-selected', 'false');

        fireEvent.keyDown(input, { key: 'ArrowDown' });

        expect(input).toHaveAttribute('aria-activedescendant', `command-palette-option-${secondCommand.id}`);
        expect(option0).toHaveAttribute('aria-selected', 'false');
        expect(option1).toHaveAttribute('aria-selected', 'true');
    });

    it('filters the rendered command options for a positive query', () => {
        render(<CommandPalette />);
        const input = screen.getByRole('combobox');

        fireEvent.change(input, { target: { value: 'track' } });

        expect(screen.getByRole('option', { name: /Add MIDI Track/ })).toBeInTheDocument();
        expect(screen.getByRole('option', { name: /Duplicate Track/ })).toBeInTheDocument();
        expect(screen.queryByRole('option', { name: /Save Project/ })).not.toBeInTheDocument();
    });

    it('restores discovery and finds named commands after the positive query is cleared', () => {
        render(<CommandPalette />);
        const input = screen.getByRole('combobox');

        expect(screen.getByRole('option', { name: /Add Audio Track/ })).toBeInTheDocument();
        fireEvent.change(input, { target: { value: 'track' } });
        expect(screen.queryByRole('option', { name: /Save Project/ })).not.toBeInTheDocument();

        fireEvent.change(input, { target: { value: '' } });
        expect(screen.getByRole('option', { name: /Add Audio Track/ })).toBeInTheDocument();

        fireEvent.change(input, { target: { value: 'save project' } });
        expect(screen.getByRole('option', { name: /Save Project/ })).toBeInTheDocument();
    });

    it('moves selection back up on ArrowUp keydown', () => {
        render(<CommandPalette />);
        const commands = ['toggle-playback', 'undo'].map((id) => {
            const command = searchCommands('').find((candidate) => candidate.id === id);
            if (!command) {
                throw new Error(`Expected registered command ${id}`);
            }
            return command;
        });
        const firstCommand = commands[0];
        const secondCommand = commands[1];
        expect(firstCommand).toBeDefined();
        expect(secondCommand).toBeDefined();
        if (!firstCommand || !secondCommand) {
            throw new Error('Expected at least two registered commands');
        }

        const input = screen.getByRole('combobox');
        const options = screen.getAllByRole('option');
        const option0 = options[0];
        const option1 = options[1];
        expect(option0).toBeDefined();
        expect(option1).toBeDefined();
        if (!option0 || !option1) {
            throw new Error('Expected at least two command options');
        }

        fireEvent.keyDown(input, { key: 'ArrowDown' });
        expect(input).toHaveAttribute('aria-activedescendant', `command-palette-option-${secondCommand.id}`);

        fireEvent.keyDown(input, { key: 'ArrowUp' });
        expect(input).toHaveAttribute('aria-activedescendant', `command-palette-option-${firstCommand.id}`);
        expect(option0).toHaveAttribute('aria-selected', 'true');
        expect(option1).toHaveAttribute('aria-selected', 'false');
    });

    it('executes the active option from flattened grouped order on Enter keydown', () => {
        render(<CommandPalette />);
        const command = searchCommands('').find((candidate) => candidate.id === 'add-audio-track');
        if (!command) {
            throw new Error('Expected registered Add Audio Track command');
        }
        const input = screen.getByRole('combobox');

        fireEvent.keyDown(input, { key: 'ArrowDown' });
        fireEvent.keyDown(input, { key: 'ArrowDown' });
        expect(input).toHaveAttribute('aria-activedescendant', 'command-palette-option-add-audio-track');
        fireEvent.keyDown(input, { key: 'Enter' });

        expect(executeUserAppAction).toHaveBeenCalledWith(command.action, { onCommitted: expect.any(Function) });
    });

    it('updates selection and aria-activedescendant on pointer move over an option', () => {
        render(<CommandPalette />);
        const commands = ['toggle-playback', 'undo'].map((id) => {
            const command = searchCommands('').find((candidate) => candidate.id === id);
            if (!command) {
                throw new Error(`Expected registered command ${id}`);
            }
            return command;
        });
        const secondCommand = commands[1];
        expect(secondCommand).toBeDefined();
        if (!secondCommand) {
            throw new Error('Expected at least two registered commands');
        }

        const input = screen.getByRole('combobox');
        const options = screen.getAllByRole('option');
        const option0 = options[0];
        const option1 = options[1];
        expect(option0).toBeDefined();
        expect(option1).toBeDefined();
        if (!option0 || !option1) {
            throw new Error('Expected at least two command options');
        }

        fireEvent.pointerMove(option1);

        expect(input).toHaveAttribute('aria-activedescendant', `command-palette-option-${secondCommand.id}`);
        expect(option1).toHaveAttribute('aria-selected', 'true');
        expect(option0).toHaveAttribute('aria-selected', 'false');
    });

    it('shows No match with Ask the agent when query has no matching commands and submits on Enter', () => {
        const closePalette = vi.fn();
        closeHook.onClose = closePalette;
        render(<CommandPalette />);
        const input = screen.getByRole('combobox');

        fireEvent.change(input, { target: { value: 'nonexistent-query-that-matches-nothing' } });

        const noMatchGroup = screen.getByRole('group', { name: 'No match' });
        const askAgent = within(noMatchGroup).getByRole('option', { name: 'Ask the agent' });
        expect(askAgent).toHaveTextContent('Sends “nonexistent-query-that-matches-nothing” as a request');
        expect(input).toHaveAttribute('aria-activedescendant', 'command-palette-ask-agent');
        expect(screen.queryByText('No commands found')).not.toBeInTheDocument();

        fireEvent.keyDown(input, { key: 'Enter' });

        expect(closePalette).toHaveBeenCalledTimes(1);
        expect(submitAdmittedPromptRequest).toHaveBeenCalledWith({
            prompt: 'nonexistent-query-that-matches-nothing',
            source: 'prompt-bar',
        });
    });

    it('groups search results by category and excludes Ask the agent from the count', () => {
        const closePalette = vi.fn();
        closeHook.onClose = closePalette;
        render(<CommandPalette />);
        const input = screen.getByRole('combobox');
        expect(screen.getByText('Suggestions')).toBeInTheDocument();

        fireEvent.change(input, { target: { value: 'autom' } });

        const groups = screen.getAllByRole('group');
        expect(groups.map((group) => group.getAttribute('aria-labelledby'))).toEqual([
            'command-palette-listbox-group-0',
            'command-palette-listbox-group-1',
            'command-palette-listbox-group-2',
            'command-palette-listbox-group-3',
            'command-palette-listbox-group-4',
        ]);
        expect(screen.getByRole('group', { name: 'Tools' })).toBeInTheDocument();
        expect(screen.getByRole('group', { name: 'Automation' })).toBeInTheDocument();
        expect(screen.getByRole('group', { name: 'View' })).toBeInTheDocument();
        expect(screen.getByRole('group', { name: 'AI' })).toBeInTheDocument();
        expect(screen.getByText('6 commands')).toBeInTheDocument();

        const orGroup = screen.getByRole('group', { name: 'Or' });
        const askAgent = within(orGroup).getByRole('option', { name: 'Ask the agent' });
        expect(askAgent).toHaveTextContent('Sends “autom” as a request');

        fireEvent.click(askAgent);

        expect(closePalette).toHaveBeenCalledTimes(1);
        expect(submitAdmittedPromptRequest).toHaveBeenCalledWith({
            prompt: 'autom',
            source: 'prompt-bar',
        });
    });

    it('uses whitespace-free aria-labelledby ids for multi-word category names', () => {
        render(<CommandPalette />);

        fireEvent.change(screen.getByRole('combobox'), { target: { value: 'Search Sample Library' } });

        const soundLibraryGroup = screen.getByRole('group', { name: 'Sound Library' });
        expect(soundLibraryGroup.getAttribute('aria-labelledby')).toMatch(/^\S+$/);
    });

    it('admits voice clicks and calls toggleVoiceInput before closing the palette', () => {
        const callOrder: string[] = [];
        vi.mocked(toggleVoiceInput).mockImplementation(() => {
            callOrder.push('toggleVoiceInput');
        });
        closeHook.onClose = () => {
            callOrder.push('closeCommandPalette');
        };
        render(<CommandPalette />);

        const voiceButton = screen.getByRole('button', { name: 'Voice command (hold V)' });
        expect(voiceButton).toHaveAttribute('data-voice-command-control', 'true');

        fireEvent.click(voiceButton);

        expect(toggleVoiceInput).toHaveBeenCalledTimes(1);
        expect(toggleVoiceInput).toHaveBeenCalledWith(expect.any(Event));
        expect(callOrder).toEqual(['toggleVoiceInput', 'closeCommandPalette']);
    });

    it('stops Delete and Backspace keydown propagation while open', () => {
        const windowKeyDown = vi.fn();
        window.addEventListener('keydown', windowKeyDown);
        try {
            render(<CommandPalette />);
            const input = screen.getByRole('combobox');

            fireEvent.keyDown(input, { key: 'Delete' });
            fireEvent.keyDown(input, { key: 'Backspace' });

            expect(windowKeyDown).not.toHaveBeenCalled();
        } finally {
            window.removeEventListener('keydown', windowKeyDown);
        }
    });

    it('replaces description with inapplicability reason and omits the Return icon when selected', () => {
        render(<CommandPalette />);
        const input = screen.getByRole('combobox');

        fireEvent.change(input, { target: { value: 'Quantize Notes' } });
        const disabledOption = screen.getByRole('option', { name: /Quantize Notes/ });
        expect(disabledOption).toHaveAttribute('aria-selected', 'true');
        expect(disabledOption).toHaveAttribute('aria-disabled', 'true');
        expect(disabledOption).toHaveTextContent('Select a MIDI clip first.');
        expect(disabledOption).not.toHaveTextContent('Quantize MIDI notes in the selected clip to the grid');
        expect(disabledOption.querySelector('svg')).toBeNull();

        fireEvent.change(input, { target: { value: 'Toggle Metronome' } });
        const enabledOption = screen.getByRole('option', { name: /Toggle Metronome/ });
        expect(enabledOption).toHaveAttribute('aria-selected', 'true');
        expect(enabledOption).toHaveAttribute('aria-disabled', 'false');
        expect(enabledOption.querySelector('svg')).not.toBeNull();
    });

    it('dispatches an activated entry with a committed-outcome observer on click', () => {
        render(<CommandPalette />);
        fireEvent.change(screen.getByRole('combobox'), { target: { value: 'metronome' } });
        fireEvent.click(screen.getByRole('option', { name: /Toggle Metronome/ }));

        expect(executeUserAppAction).toHaveBeenCalledWith(
            { type: 'toggleMetronome' },
            { onCommitted: expect.any(Function) }
        );
    });

    it('shows a small categorized discovery set instead of the full registry for an empty query', () => {
        render(<CommandPalette />);

        expect(screen.getAllByRole('option').length).toBeLessThan(searchCommands('').length);
        expect(screen.getByRole('group', { name: 'Transport' })).toBeInTheDocument();
        expect(screen.getByRole('group', { name: 'Edit' })).toBeInTheDocument();
    });

    it.each([
        { query: 'metronome', option: /Toggle Metronome/ },
        { query: 'Add Bus Track', option: /Add Bus Track/ },
    ])('puts the committed $option command in Recent when the query is cleared', async ({ query, option }) => {
        render(<CommandPalette />);
        const input = screen.getByRole('combobox');

        fireEvent.change(input, { target: { value: query } });
        fireEvent.click(screen.getByRole('option', { name: option }));
        fireEvent.change(input, { target: { value: '' } });

        await waitFor(() => expect(screen.getByRole('group', { name: 'Recent' })).toBeInTheDocument());
        expect(screen.getAllByRole('option')[0]).toHaveAccessibleName(option);
    });

    it.each([
        { query: 'metronome', option: /Toggle Metronome/ },
        { query: 'Add Bus Track', option: /Add Bus Track/ },
    ])('keeps the uncommitted $option command out of Recent', ({ query, option }) => {
        vi.mocked(executeUserAppAction).mockResolvedValue(undefined);
        render(<CommandPalette />);
        const input = screen.getByRole('combobox');

        fireEvent.change(input, { target: { value: query } });
        fireEvent.click(screen.getByRole('option', { name: option }));
        fireEvent.change(input, { target: { value: '' } });

        expect(screen.queryByRole('group', { name: 'Recent' })).not.toBeInTheDocument();
    });

    it('explains a missing clip selection before execution without dispatching the command', () => {
        render(<CommandPalette />);
        const input = screen.getByRole('combobox');
        fireEvent.change(input, { target: { value: 'Quantize Notes' } });

        const option = screen.getByRole('option', { name: 'Quantize Notes' });
        expect(option).toHaveAccessibleName('Quantize Notes');
        expect(option).toHaveAccessibleDescription(/Select a MIDI clip first\./);
        expect(option).toHaveAttribute('aria-disabled', 'true');
        expect(option).toHaveClass('whitespace-normal');
        expect(option).not.toHaveClass('whitespace-nowrap');
        fireEvent.click(option);
        fireEvent.keyDown(input, { key: 'Enter' });

        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(input).toBeInTheDocument();
    });

    it('exposes exact option names via aria-labelledby and metadata via aria-describedby', () => {
        const addAudioTrack = searchCommands('Add Audio Track').find(
            (candidate) => candidate.label === 'Add Audio Track'
        );
        if (!addAudioTrack || !addAudioTrack.shortcut) {
            throw new Error('Expected registered Add Audio Track command with shortcut');
        }
        render(<CommandPalette />);
        const input = screen.getByRole('combobox');

        fireEvent.change(input, { target: { value: 'Add Audio Track' } });
        const enabledOption = screen.getByRole('option', { name: 'Add Audio Track' });
        expect(enabledOption).toHaveAccessibleName('Add Audio Track');
        expect(enabledOption).toHaveAccessibleDescription(`${addAudioTrack.description} ${addAudioTrack.shortcut}`);

        fireEvent.change(input, { target: { value: 'Quantize Notes' } });
        const unavailableOption = screen.getByRole('option', { name: 'Quantize Notes' });
        expect(unavailableOption).toHaveAccessibleName('Quantize Notes');
        expect(unavailableOption).toHaveAccessibleDescription(/Select a MIDI clip first\./);
        expect(unavailableOption).not.toHaveAccessibleDescription(
            /Quantize MIDI notes in the selected clip to the grid/
        );

        fireEvent.change(input, { target: { value: 'make a beat' } });
        const askAgentOption = screen.getByRole('option', { name: 'Ask the agent' });
        expect(askAgentOption).toHaveAccessibleName('Ask the agent');
        expect(askAgentOption).toHaveAccessibleDescription('Sends “make a beat” as a request');
    });

    it('pulls focus back to the input when something outside the open palette takes it', async () => {
        render(
            <>
                <button type="button">Outside</button>
                <CommandPalette />
            </>
        );
        const input = screen.getByRole('combobox');
        await waitFor(() => {
            expect(input).toHaveFocus();
        });

        screen.getByRole('button', { name: 'Outside', hidden: true }).focus();

        expect(document.activeElement).toBe(input);
    });

    describe('focus after the palette closes', () => {
        const commandFocus = createStore({ initialData: { wanted: false } });

        /** Takes focus on mount, after the closing dialog has let go of its focus trap. */
        const CommandTarget = (): ReactElement => {
            const ref = useRef<HTMLButtonElement>(null);
            useEffect(() => ref.current?.focus(), []);
            return (
                <button ref={ref} type="button">
                    Command target
                </button>
            );
        };

        const Workspace = (): ReactElement => {
            const wanted = useStore(commandFocus, { wanted: false }).wanted;
            return (
                <>
                    <button
                        type="button"
                        onClick={() => workspaceStore.set({ ...defaultWorkspaceState, commandPaletteOpen: true })}
                    >
                        Opener
                    </button>
                    {wanted ? <CommandTarget /> : null}
                    <CommandPalette />
                </>
            );
        };

        const openFromOpener = async () => {
            workspaceStore.set(defaultWorkspaceState);
            closeHook.onClose = () => workspaceStore.set({ ...defaultWorkspaceState, commandPaletteOpen: false });
            render(<Workspace />);
            const opener = screen.getByRole('button', { name: 'Opener' });
            act(() => opener.focus());
            fireEvent.click(opener);
            const search = screen.getByRole('combobox');
            await waitFor(() => expect(search).toHaveFocus());

            // The closing dialog announces the moment it hands focus back.
            const dialog = screen.getByRole('dialog');
            const handedBack = new Promise<void>((resolve) => {
                dialog.addEventListener('focusScope.autoFocusOnUnmount', () => resolve(), { once: true });
            });

            return { opener, search, handedBack };
        };

        beforeEach(() => {
            commandFocus.set({ wanted: false });
        });

        it('returns to where it was when Escape closes the palette', async () => {
            const { opener, search, handedBack } = await openFromOpener();

            fireEvent.keyDown(search, { key: 'Escape' });
            await act(() => handedBack);

            expect(opener).toHaveFocus();
        });

        it('returns to where it was after a command that moves no focus', async () => {
            const { opener, search, handedBack } = await openFromOpener();

            fireEvent.keyDown(search, { key: 'Enter' });
            await act(() => handedBack);

            expect(executeUserAppAction).toHaveBeenCalledOnce();
            expect(opener).toHaveFocus();
        });

        it('stays where a command moved it', async () => {
            vi.mocked(executeUserAppAction).mockImplementation(async () => {
                commandFocus.set({ wanted: true });
            });
            const { search, handedBack } = await openFromOpener();

            fireEvent.keyDown(search, { key: 'Enter' });
            await act(() => handedBack);

            expect(screen.getByRole('button', { name: 'Command target' })).toHaveFocus();
        });
    });
});
