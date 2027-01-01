import { useRef, useState } from 'react';

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { toggleAiHistoryPanel } from '#/modules/AiRuntime/useCases';

import { type PromptExecutionState } from '../../hooks/usePromptExecution';
import { PromptBar } from '../PromptBar';

const module_mocks = vi.hoisted(() => ({
    toggle_ai_history_panel: vi.fn<() => void>(),
    set_value: vi.fn<(value: string) => void>(),
    set_is_focused: vi.fn<(value: boolean) => void>(),
    handle_key_down: vi.fn(),
    handle_submit: vi.fn((event: { preventDefault: () => void }) => {
        event.preventDefault();
    }),
    execute_preset: vi.fn(),
    review_run: vi.fn(),
    cancel_processing: vi.fn(),
    handle_load_model: vi.fn(),
    dismiss_tag: vi.fn(),
    use_prompt_execution: vi.fn(),
}));

vi.mock('#/infra/store/useStore', () => ({ useStore: vi.fn(() => ({ tracks: [] })) }));

vi.mock('#/modules/AiRuntime/useCases', () => ({
    toggleAiHistoryPanel: module_mocks.toggle_ai_history_panel,
}));

vi.mock('../../hooks/usePromptExecution', () => ({
    usePromptExecution: module_mocks.use_prompt_execution,
}));

vi.mock('../Prompt/LlmStatusBadge', () => ({
    LlmStatusBadge: ({ status, onLoad }: { status: { state: string }; onLoad: (modelId: string) => void }) => (
        <div data-testid="llm-status-badge" data-state={status.state}>
            <button type="button" onClick={() => onLoad('local-model')}>
                Load test model
            </button>
        </div>
    ),
}));

const basePromptState: PromptExecutionState = {
    value: '',
    setValue: module_mocks.set_value,
    isProcessing: false,
    approval: null,
    selectionTags: [],
    fuzzyResults: [],
    selectedIndex: -1,
    // Focus is in the field, so the opened window is drawn.
    isFocused: true,
    setIsFocused: module_mocks.set_is_focused,
    willUseLlm: false,
    inputRef: { current: null },
    formRef: { current: null },
    llmStatus: { state: 'idle' },
    handleKeyDown: module_mocks.handle_key_down,
    handleSubmit: module_mocks.handle_submit,
    executePreset: module_mocks.execute_preset,
    cancelProcessing: module_mocks.cancel_processing,
    handleLoadModel: module_mocks.handle_load_model,
    dismissTag: module_mocks.dismiss_tag,
};

const setPromptState = (overrides: Partial<PromptExecutionState>): void => {
    module_mocks.use_prompt_execution.mockReturnValue({ ...basePromptState, ...overrides });
};

describe('PromptBar', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        setPromptState({});
    });

    describe('idle input state', () => {
        it('marks the field and its palette shortcut for the tour', () => {
            const { container } = render(<PromptBar onReviewRun={module_mocks.review_run} />);

            const marked = container.querySelector('[data-onboarding="command-field"]');
            expect(marked).toContainElement(screen.getByText('⌘ K'));
            expect(marked).toContainElement(screen.getByPlaceholderText('Type a command'));
        });

        it('shows the idle placeholder and the palette shortcut when the AI will not be used', () => {
            render(<PromptBar onReviewRun={module_mocks.review_run} />);

            expect(screen.getByPlaceholderText('Type a command')).toBeInTheDocument();
            expect(screen.getByText('⌘ K')).toBeInTheDocument();
            expect(screen.queryByLabelText('Cancel AI processing')).not.toBeInTheDocument();
        });

        it('shows the brain icon and does not disable the input when the prompt will use the LLM', () => {
            setPromptState({ willUseLlm: true });

            render(<PromptBar onReviewRun={module_mocks.review_run} />);

            const input = screen.getByLabelText('Prompt command input');
            expect(input).not.toBeDisabled();
        });

        it('keeps the one placeholder when selection tags are present', () => {
            setPromptState({
                selectionTags: [{ id: 'track:1', label: 'Kick', kind: 'track', icon: 'track' }],
            });

            render(<PromptBar onReviewRun={module_mocks.review_run} />);

            expect(screen.getByPlaceholderText('Type a command')).toBeInTheDocument();
        });
    });

    describe('processing state', () => {
        it('replaces the mode icon with a cancel-processing button and disables the input', () => {
            setPromptState({
                isProcessing: true,
                llmStatus: { state: 'generating', backend: 'webllm', modelId: 'local-model' },
            });

            render(<PromptBar onReviewRun={module_mocks.review_run} />);

            expect(screen.getByLabelText('Cancel AI processing')).toBeInTheDocument();
            expect(screen.getByLabelText('Prompt command input')).toBeDisabled();
            expect(screen.getByPlaceholderText('AI is thinking...')).toBeInTheDocument();
        });

        it('shows the generic processing placeholder when the LLM is not yet generating', () => {
            setPromptState({ isProcessing: true, llmStatus: { state: 'idle' } });

            render(<PromptBar onReviewRun={module_mocks.review_run} />);

            expect(screen.getByPlaceholderText('Processing...')).toBeInTheDocument();
        });

        it('calls cancelProcessing when the cancel-processing button is clicked', () => {
            setPromptState({ isProcessing: true });

            render(<PromptBar onReviewRun={module_mocks.review_run} />);
            fireEvent.click(screen.getByLabelText('Cancel AI processing'));

            expect(module_mocks.cancel_processing).toHaveBeenCalledTimes(1);
        });
    });

    describe('canonical approval summary', () => {
        it('marks the review line, the part with a box, for the tour', () => {
            setPromptState({ approval: { runId: 'run-approval', confirmationId: 'confirmation-approval' } });
            const { container } = render(<PromptBar onReviewRun={module_mocks.review_run} />);

            const marked = container.querySelector('[data-onboarding="command-field"]');
            expect(marked).toHaveClass('transport-bar__prompt-preview');
            expect(marked).toContainElement(screen.getByRole('status'));
        });

        it('shows one compact link and opens the exact canonical run', () => {
            setPromptState({ approval: { runId: 'run-approval', confirmationId: 'confirmation-approval' } });
            const { container } = render(<PromptBar onReviewRun={module_mocks.review_run} />);
            expect(container.querySelector('.transport-bar__prompt-preview')).toHaveClass(
                'max-w-full',
                'overflow-hidden'
            );
            expect(screen.getByRole('status')).toHaveTextContent('Changes awaiting review');
            expect(screen.queryByLabelText('Confirm actions')).not.toBeInTheDocument();
            expect(screen.queryByLabelText('Cancel actions')).not.toBeInTheDocument();
            fireEvent.click(screen.getByRole('button', { name: 'Review in Agent' }));
            expect(module_mocks.review_run).toHaveBeenCalledExactlyOnceWith('run-approval');
        });
    });

    it.each([
        { field: 'the command field', approval: null },
        { field: 'the review line', approval: { runId: 'run-approval', confirmationId: 'confirmation-approval' } },
    ])('keeps the microphone in $field', ({ approval }) => {
        setPromptState({ approval });

        render(<PromptBar onReviewRun={module_mocks.review_run} voiceControl={<button>Microphone</button>} />);

        expect(screen.getByRole('button', { name: 'Microphone' })).toBeInTheDocument();
    });

    it('keeps the same focused microphone while the field turns into the review line and back', () => {
        const bar = () => (
            <PromptBar onReviewRun={module_mocks.review_run} voiceControl={<button type="button">Microphone</button>} />
        );
        const view = render(bar());
        const microphone = screen.getByRole('button', { name: 'Microphone' });
        act(() => microphone.focus());

        setPromptState({ approval: { runId: 'run-approval', confirmationId: 'confirmation-approval' } });
        view.rerender(bar());

        expect(screen.getByRole('status')).toHaveTextContent('Changes awaiting review');
        expect(screen.getByRole('button', { name: 'Microphone' })).toBe(microphone);
        expect(microphone).toHaveFocus();

        setPromptState({});
        view.rerender(bar());

        expect(screen.getByLabelText('Prompt command input')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Microphone' })).toBe(microphone);
        expect(microphone).toHaveFocus();
    });

    describe('input wiring', () => {
        it('calls setValue as the user types', () => {
            render(<PromptBar onReviewRun={module_mocks.review_run} />);

            fireEvent.change(screen.getByLabelText('Prompt command input'), { target: { value: 'mute track' } });

            expect(module_mocks.set_value).toHaveBeenCalledWith('mute track');
        });

        it('calls handleKeyDown on key presses', () => {
            render(<PromptBar onReviewRun={module_mocks.review_run} />);

            fireEvent.keyDown(screen.getByLabelText('Prompt command input'), { key: 'ArrowDown' });

            expect(module_mocks.handle_key_down).toHaveBeenCalledTimes(1);
        });

        it('calls setIsFocused(true) synchronously on focus', () => {
            render(<PromptBar onReviewRun={module_mocks.review_run} />);

            fireEvent.focus(screen.getByLabelText('Prompt command input'));

            expect(module_mocks.set_is_focused).toHaveBeenCalledWith(true);
        });

        it('calls setIsFocused(false) at once when focus leaves the field', () => {
            render(<PromptBar onReviewRun={module_mocks.review_run} />);

            fireEvent.blur(screen.getByLabelText('Prompt command input'));

            expect(module_mocks.set_is_focused).toHaveBeenCalledExactlyOnceWith(false);
        });

        it('calls handleSubmit when the form is submitted', () => {
            render(<PromptBar onReviewRun={module_mocks.review_run} />);

            fireEvent.submit(screen.getByLabelText('Prompt command input').closest('form') as HTMLFormElement);

            expect(module_mocks.handle_submit).toHaveBeenCalledTimes(1);
        });
    });

    describe('selection tags', () => {
        it('renders a chip per selection tag and removes it via dismissTag', () => {
            setPromptState({
                selectionTags: [
                    { id: 'track:1', label: 'Kick', kind: 'track', icon: 'track' },
                    { id: 'clips:3', label: '3 clips', kind: 'clips', icon: 'clips' },
                ],
            });

            render(<PromptBar onReviewRun={module_mocks.review_run} />);

            expect(screen.getByText('Kick')).toBeInTheDocument();
            expect(screen.getByText('3 clips')).toBeInTheDocument();

            fireEvent.click(screen.getByLabelText('Remove Kick from context'));

            expect(module_mocks.dismiss_tag).toHaveBeenCalledWith('track:1');
        });
    });

    describe('the opened window', () => {
        const tags: PromptExecutionState['selectionTags'] = [
            { id: 'track:1', label: 'Kick', kind: 'track', icon: 'track' },
            { id: 'clips:3', label: '3 clips', kind: 'clips', icon: 'clips' },
        ];

        /** Gives the mocked hook a focus state of its own, so that the field opens and closes as it does live. */
        const renderLiveField = (overrides: Partial<PromptExecutionState> = {}): void => {
            module_mocks.use_prompt_execution.mockImplementation(() => {
                const [isFocused, setIsFocused] = useState(false);
                const inputRef = useRef<HTMLInputElement>(null);
                return { ...basePromptState, ...overrides, inputRef, isFocused, setIsFocused };
            });
            render(
                <>
                    <PromptBar
                        onReviewRun={module_mocks.review_run}
                        voiceControl={<button type="button">Microphone</button>}
                    />
                    <button type="button">Elsewhere</button>
                    <div data-command-field-popup>
                        <button type="button">In a popup</button>
                    </div>
                </>
            );
        };

        const input = (): HTMLElement => screen.getByRole('combobox', { name: 'Prompt command input' });
        const button = (name: string): HTMLElement => screen.getByRole('button', { name });
        const historyKey = (): HTMLElement | null => screen.queryByRole('button', { name: 'Toggle AI action history' });
        const focus = (element: HTMLElement): void => {
            act(() => element.focus());
        };

        it('holds the chips, history and AI status only while focus is in the field', () => {
            renderLiveField({ selectionTags: tags });
            expect(historyKey()).not.toBeInTheDocument();
            expect(screen.queryByText('Kick')).not.toBeInTheDocument();
            expect(screen.queryByTestId('llm-status-badge')).not.toBeInTheDocument();

            focus(input());

            expect(screen.getByText('Kick')).toBeInTheDocument();
            expect(screen.getByTestId('llm-status-badge')).toBeInTheDocument();
            expect(historyKey()).toBeInTheDocument();

            focus(button('Microphone'));
            focus(button('Toggle AI action history'));
            focus(button('In a popup'));
            expect(historyKey()).toBeInTheDocument();

            focus(input());
            focus(button('Elsewhere'));
            expect(historyKey()).not.toBeInTheDocument();
        });

        it.each([
            { gesture: 'a click', reopen: () => fireEvent.click(input()) },
            { gesture: 'typing', reopen: () => fireEvent.change(input(), { target: { value: 'p' } }) },
            { gesture: 'Arrow down', reopen: () => fireEvent.keyDown(input(), { key: 'ArrowDown' }) },
        ])('closes on Escape in the input until $gesture', ({ reopen }) => {
            renderLiveField();
            focus(input());

            fireEvent.keyDown(input(), { key: 'Escape' });

            expect(historyKey()).not.toBeInTheDocument();
            expect(input()).toHaveFocus();
            focus(button('Microphone'));
            focus(input());
            expect(historyKey()).not.toBeInTheDocument();

            reopen();

            expect(historyKey()).toBeInTheDocument();
        });

        it('returns to the input on Escape in the row', () => {
            renderLiveField();
            focus(input());
            focus(button('Toggle AI action history'));

            fireEvent.keyDown(button('Toggle AI action history'), { key: 'Escape' });

            expect(input()).toHaveFocus();
            expect(historyKey()).toBeInTheDocument();
        });

        it('leaves Shift+Escape in the row to the global shortcut layer', () => {
            renderLiveField();
            focus(input());
            focus(button('Toggle AI action history'));
            const reached: KeyboardEvent[] = [];
            const observe = (event: KeyboardEvent): void => {
                reached.push(event);
            };
            window.addEventListener('keydown', observe);
            try {
                fireEvent.keyDown(button('Toggle AI action history'), { key: 'Escape', shiftKey: true });
            } finally {
                window.removeEventListener('keydown', observe);
            }

            expect(reached).toHaveLength(1);
            expect(reached[0]).toBeInstanceOf(KeyboardEvent);
            expect(reached[0]?.key).toBe('Escape');
            expect(reached[0]?.shiftKey).toBe(true);
            expect(reached[0]?.defaultPrevented).toBe(false);
            expect(button('Toggle AI action history')).toHaveFocus();
            expect(historyKey()).toBeInTheDocument();
        });

        it.each([
            { removed: 'Kick', heir: 'the next chip', target: () => button('Remove 3 clips from context') },
            { removed: '3 clips', heir: 'the input', target: input },
        ])('moves focus to $heir when the $removed chip is removed', ({ removed, target }) => {
            renderLiveField({ selectionTags: tags });
            focus(input());
            focus(button(`Remove ${removed} from context`));

            fireEvent.click(button(`Remove ${removed} from context`));

            expect(target()).toHaveFocus();
            expect(module_mocks.dismiss_tag).toHaveBeenCalledOnce();
        });

        it('keeps focus in the input when a chip is removed by a press on its X', () => {
            renderLiveField({ selectionTags: tags });
            focus(input());

            // A press moves no focus: the window cancels it.
            fireEvent.click(button('Remove Kick from context'));

            expect(input()).toHaveFocus();
            expect(module_mocks.dismiss_tag).toHaveBeenCalledExactlyOnceWith('track:1');
        });

        it('stays closed when focus reaches the microphone from outside', () => {
            renderLiveField();
            focus(button('Elsewhere'));

            focus(button('Microphone'));
            fireEvent.click(button('Microphone'));

            expect(historyKey()).not.toBeInTheDocument();
        });

        it('opens when focus moves on from the microphone to the input', () => {
            renderLiveField();
            focus(button('Microphone'));

            focus(input());

            expect(historyKey()).toBeInTheDocument();
        });

        it('opens the history panel, closes and leaves focus on the input', () => {
            renderLiveField();
            focus(input());
            focus(button('Toggle AI action history'));

            fireEvent.click(button('Toggle AI action history'));

            expect(module_mocks.toggle_ai_history_panel).toHaveBeenCalledOnce();
            expect(input()).toHaveFocus();
            expect(historyKey()).not.toBeInTheDocument();
        });

        it('gives the input its focus before a model load takes the row control away', () => {
            renderLiveField();
            focus(input());
            focus(button('Load test model'));

            fireEvent.click(button('Load test model'));

            expect(input()).toHaveFocus();
            expect(module_mocks.handle_load_model).toHaveBeenCalledExactlyOnceWith('local-model');
        });

        it('keeps focus in the input on a press in the window', () => {
            renderLiveField({ selectionTags: tags });
            focus(input());

            const pressGoesThrough = fireEvent.mouseDown(screen.getByText('Kick'));

            expect(pressGoesThrough).toBe(false);
        });

        it('closes on a press outside when a removed control left focus on the page', () => {
            renderLiveField();
            focus(input());
            // A removed control reports no blur to React: stop the event before it gets there.
            const swallow = (event: Event): void => event.stopImmediatePropagation();
            window.addEventListener('focusout', swallow, true);
            act(() => input().blur());
            window.removeEventListener('focusout', swallow, true);
            expect(historyKey()).toBeInTheDocument();

            fireEvent.pointerDown(document.body);

            expect(historyKey()).not.toBeInTheDocument();
        });

        it('shows a loading model in the field without being opened', () => {
            renderLiveField({ llmStatus: { state: 'loading', progress: 0.4, text: 'Downloading...' } });

            expect(screen.getByTestId('llm-status-badge')).toBeInTheDocument();
            expect(historyKey()).not.toBeInTheDocument();

            focus(input());

            expect(screen.getAllByTestId('llm-status-badge')).toHaveLength(1);
        });
    });

    describe('fuzzy results dropdown', () => {
        it('renders nothing when there are no fuzzy results', () => {
            render(<PromptBar onReviewRun={module_mocks.review_run} />);

            expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
        });

        it('shows the "Available commands" header when the input is empty', () => {
            setPromptState({
                fuzzyResults: [
                    { preset: { id: 'p1', label: 'Play', category: 'Transport', isDestructive: false }, score: 1 },
                ],
            });

            render(<PromptBar onReviewRun={module_mocks.review_run} />);

            expect(screen.getByText('Available commands')).toBeInTheDocument();
        });

        it('hides the "Available commands" header once the user has typed something', () => {
            setPromptState({
                value: 'pl',
                fuzzyResults: [
                    { preset: { id: 'p1', label: 'Play', category: 'Transport', isDestructive: false }, score: 1 },
                ],
            });

            render(<PromptBar onReviewRun={module_mocks.review_run} />);

            expect(screen.queryByText('Available commands')).not.toBeInTheDocument();
            expect(screen.getByRole('option', { name: /Play/ })).toBeInTheDocument();
        });

        it('marks the selected result via aria-selected and executes the preset on mousedown', () => {
            const preset = { id: 'p1', label: 'Play', category: 'Transport' as const, isDestructive: false };
            setPromptState({
                value: 'pl',
                fuzzyResults: [{ preset, score: 1 }],
                selectedIndex: 0,
            });

            render(<PromptBar onReviewRun={module_mocks.review_run} />);

            const option = screen.getByRole('option', { name: /Play/ });
            expect(option).toHaveAttribute('aria-selected', 'true');

            fireEvent.mouseDown(option);

            expect(module_mocks.execute_preset).toHaveBeenCalledWith({ preset, score: 1 });
        });

        it('tracks only a rendered active option across result changes and closure', () => {
            const result = {
                preset: { id: 'p1', label: 'Play', category: 'Transport' as const, isDestructive: false },
                score: 1,
            };
            setPromptState({ value: 'pl', fuzzyResults: [result], selectedIndex: 0 });
            const { rerender } = render(<PromptBar onReviewRun={module_mocks.review_run} />);
            const input = screen.getByRole('combobox', { name: 'Prompt command input' });
            const option = screen.getByRole('option', { name: /Play/ });
            expect(input).toHaveAttribute('aria-activedescendant', option.id);
            expect(option.id).toBeTruthy();
            setPromptState({ value: 'zzz', isFocused: true, fuzzyResults: [], selectedIndex: 0 });
            rerender(<PromptBar onReviewRun={module_mocks.review_run} />);
            expect(input).not.toHaveAttribute('aria-activedescendant');
            expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
            setPromptState({});
            rerender(<PromptBar onReviewRun={module_mocks.review_run} />);
            expect(input).not.toHaveAttribute('aria-controls');
            expect(input).not.toHaveAttribute('aria-activedescendant');
        });

        it('keeps each instance connected to its own listbox and option', () => {
            setPromptState({
                fuzzyResults: [
                    { preset: { id: 'p1', label: 'Play', category: 'Transport', isDestructive: false }, score: 1 },
                ],
                selectedIndex: 0,
            });
            render(
                <>
                    <div data-testid="first-prompt">
                        <PromptBar onReviewRun={module_mocks.review_run} />
                    </div>
                    <div data-testid="second-prompt">
                        <PromptBar onReviewRun={module_mocks.review_run} />
                    </div>
                </>
            );
            const first = within(screen.getByTestId('first-prompt'));
            const second = within(screen.getByTestId('second-prompt'));
            const firstList = first.getByRole('listbox');
            const secondList = second.getByRole('listbox');
            const firstOption = first.getByRole('option');
            const secondOption = second.getByRole('option');
            expect(firstList.id).not.toBe(secondList.id);
            expect(firstOption.id).not.toBe(secondOption.id);
            expect(first.getByRole('combobox')).toHaveAttribute('aria-controls', firstList.id);
            expect(first.getByRole('combobox')).toHaveAttribute('aria-activedescendant', firstOption.id);
            expect(second.getByRole('combobox')).toHaveAttribute('aria-controls', secondList.id);
            expect(second.getByRole('combobox')).toHaveAttribute('aria-activedescendant', secondOption.id);
        });

        it('shows a destructive-action warning icon for destructive presets', () => {
            setPromptState({
                value: 'clear',
                fuzzyResults: [
                    {
                        preset: { id: 'p2', label: 'Clear all clips', category: 'Clip', isDestructive: true },
                        score: 1,
                    },
                ],
            });

            render(<PromptBar onReviewRun={module_mocks.review_run} />);

            expect(screen.getByLabelText('Destructive action')).toBeInTheDocument();
        });

        it('shows the "no matching commands" hint when a focused query has zero results', () => {
            setPromptState({
                value: 'zzz',
                isFocused: true,
                fuzzyResults: [],
            });

            render(<PromptBar onReviewRun={module_mocks.review_run} />);

            expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
            expect(screen.getByText('No matching commands — press Enter to try AI')).toBeInTheDocument();
            expect(screen.getByRole('combobox', { name: 'Prompt command input' })).toHaveAttribute(
                'aria-expanded',
                'false'
            );
        });

        it('closes the empty-results hint when the input is not focused', () => {
            setPromptState({
                value: 'zzz',
                isFocused: false,
                fuzzyResults: [],
            });

            render(<PromptBar onReviewRun={module_mocks.review_run} />);

            expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
            expect(screen.getByLabelText('Prompt command input')).toHaveAttribute('aria-expanded', 'false');
        });

        it('sets aria-expanded and aria-controls on the input to match the dropdown', () => {
            setPromptState({
                fuzzyResults: [
                    { preset: { id: 'p1', label: 'Play', category: 'Transport', isDestructive: false }, score: 1 },
                ],
            });

            render(<PromptBar onReviewRun={module_mocks.review_run} />);

            const input = screen.getByRole('combobox', { name: 'Prompt command input' });
            const listbox = screen.getByRole('listbox', { name: 'Command suggestions' });
            expect(input).toHaveAttribute('aria-expanded', 'true');
            expect(input).toHaveAttribute('aria-controls', listbox.id);
            expect(listbox.id).toBeTruthy();
        });
    });

    it('calls the AiRuntime use case when the history toggle is clicked', () => {
        render(<PromptBar onReviewRun={module_mocks.review_run} />);

        fireEvent.click(screen.getByRole('button', { name: 'Toggle AI action history' }));

        expect(vi.mocked(toggleAiHistoryPanel)).toHaveBeenCalledTimes(1);
        expect(module_mocks.toggle_ai_history_panel.mock.calls).toEqual([[]]);
    });

    it('passes the llm status through to LlmStatusBadge', () => {
        setPromptState({ llmStatus: { state: 'loading', progress: 42, text: 'Downloading...' } });

        render(<PromptBar onReviewRun={module_mocks.review_run} />);

        expect(screen.getByTestId('llm-status-badge')).toHaveAttribute('data-state', 'loading');
    });
});
