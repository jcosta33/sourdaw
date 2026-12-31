import { createRef } from 'react';

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { ChatComposer } from '../ChatComposer';

/**
 * Deep branch specs for ChatComposer: placeholder text, action button
 * (disabled/onClick wiring), mode and Think controls, the Model slot, textarea
 * disabled state, and onChange.
 */

function defaultProps(overrides: Record<string, unknown> = {}) {
    return {
        executionMode: 'explain' as const,
        executionModes: ['explain', 'plan', 'preview', 'apply', 'macro'] as const,
        enableReasoning: false,
        isGenerating: false,
        inputValue: '',
        textareaRef: createRef<HTMLTextAreaElement>(),
        onChange: vi.fn(),
        onKeyDown: vi.fn(),
        onExecutionModeChange: vi.fn(),
        onToggleReasoning: vi.fn(),
        onSend: vi.fn(),
        onStop: vi.fn(),
        llmAvailable: true,
        isCheckingLlmAvailability: false,
        ...overrides,
    };
}

describe('ChatComposer — Mode slot while generating', () => {
    it('draws the value, the word and the arrow as unavailable', () => {
        render(<ChatComposer {...defaultProps({ isGenerating: true })} />);
        const select = screen.getByRole('combobox', { name: 'Agent execution mode' });

        expect(select).toBeDisabled();
        expect(select).toHaveClass(
            'disabled:text-label-unavailable',
            'disabled:[--select-chevron-ink:var(--color-label-unavailable)]',
            'forced-colors:disabled:text-[GrayText]'
        );
        expect(screen.getByText('Mode')).toHaveClass(
            'group-has-[select:disabled]/mode:text-label-unavailable',
            'forced-colors:group-has-[select:disabled]/mode:text-[GrayText]'
        );
    });
});

describe('ChatComposer — placeholder text', () => {
    it('shows default placeholder when not generating and in chat mode', () => {
        render(<ChatComposer {...defaultProps()} />);
        expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', 'Ask, or say what to change');
    });

    it('shows "AI is thinking..." when generating', () => {
        render(<ChatComposer {...defaultProps({ isGenerating: true })} />);
        expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', 'AI is thinking...');
    });

    it('shows the same placeholder in a write-capable mode', () => {
        render(<ChatComposer {...defaultProps({ executionMode: 'apply' })} />);
        expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', 'Ask, or say what to change');
    });

    it('generating placeholder takes priority over execution mode', () => {
        render(<ChatComposer {...defaultProps({ isGenerating: true, executionMode: 'apply' })} />);
        expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', 'AI is thinking...');
    });

    it('says no model is ready when the AI is unavailable', () => {
        render(<ChatComposer {...defaultProps({ llmAvailable: false })} />);
        expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', 'No AI model is ready');
    });

    it('keeps the thinking placeholder while generating even when the AI is unavailable', () => {
        render(<ChatComposer {...defaultProps({ llmAvailable: false, isGenerating: true })} />);
        expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', 'AI is thinking...');
    });

    it('does not say no model is ready while availability is still being checked', () => {
        render(<ChatComposer {...defaultProps({ llmAvailable: false, isCheckingLlmAvailability: true })} />);
        expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', 'Ask, or say what to change');
    });
});

describe('ChatComposer — Model slot', () => {
    it('shows the supplied route badge when the AI is available', () => {
        render(<ChatComposer {...defaultProps({ routeBadge: <span>Local route</span> })} />);
        expect(screen.getByText('Local route')).toBeInTheDocument();
        expect(screen.queryByText('Model')).not.toBeInTheDocument();
    });

    it('reads None in place of the route badge when the AI is unavailable', () => {
        render(<ChatComposer {...defaultProps({ llmAvailable: false, routeBadge: <span>Local route</span> })} />);
        expect(screen.getByText('Model')).toBeInTheDocument();
        expect(screen.getByText('None')).toBeInTheDocument();
        expect(screen.queryByText('Local route')).not.toBeInTheDocument();
    });

    it('reads Checking while availability is being detected', () => {
        render(<ChatComposer {...defaultProps({ llmAvailable: false, isCheckingLlmAvailability: true })} />);
        expect(screen.getByText('Model')).toBeInTheDocument();
        expect(screen.getByText('Checking…')).toBeInTheDocument();
        expect(screen.queryByText('None')).not.toBeInTheDocument();
    });
});

describe('ChatComposer — textarea disabled state', () => {
    it('disables textarea when generating', () => {
        render(<ChatComposer {...defaultProps({ isGenerating: true })} />);
        expect(screen.getByRole('textbox')).toBeDisabled();
    });

    it('keeps textarea enabled without requiring model availability', () => {
        render(<ChatComposer {...defaultProps()} />);
        expect(screen.getByRole('textbox')).toBeEnabled();
    });

    it('enables textarea when not generating and LLM is available', () => {
        render(<ChatComposer {...defaultProps({ isGenerating: false })} />);
        expect(screen.getByRole('textbox')).toBeEnabled();
    });
});

describe('ChatComposer — onChange', () => {
    it('fires onChange with the new value when typing', () => {
        const onChange = vi.fn();
        render(<ChatComposer {...defaultProps({ onChange })} />);
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'hello world' } });
        expect(onChange).toHaveBeenCalledWith('hello world');
    });
});

describe('ChatComposer — action button (Send/Stop)', () => {
    it('disables send button when input is empty', () => {
        render(<ChatComposer {...defaultProps({ inputValue: '' })} />);
        expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
    });

    it('enables send button when input has text and LLM is available', () => {
        render(<ChatComposer {...defaultProps({ inputValue: 'hello' })} />);
        expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled();
    });

    it('keeps send enabled with nonblank input without requiring model availability', () => {
        render(<ChatComposer {...defaultProps({ inputValue: 'hello', llmAvailable: false })} />);
        expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled();
    });

    it('calls onSend when clicked (not generating)', () => {
        const onSend = vi.fn();
        render(<ChatComposer {...defaultProps({ inputValue: 'hello', onSend })} />);
        fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
        expect(onSend).toHaveBeenCalledTimes(1);
    });

    it('calls onStop when clicked (generating)', () => {
        const onStop = vi.fn();
        const onSend = vi.fn();
        render(<ChatComposer {...defaultProps({ isGenerating: true, onStop, onSend })} />);
        fireEvent.click(screen.getByRole('button', { name: 'Stop generation' }));
        expect(onStop).toHaveBeenCalledTimes(1);
        expect(onSend).not.toHaveBeenCalled();
    });

    it('action button is enabled when generating (to allow stop)', () => {
        render(<ChatComposer {...defaultProps({ isGenerating: true, inputValue: '' })} />);
        expect(screen.getByRole('button', { name: 'Stop generation' })).toBeEnabled();
    });
});

describe('ChatComposer — mode and toggle controls', () => {
    it('reports an explicit execution mode selection', () => {
        const onExecutionModeChange = vi.fn();
        render(<ChatComposer {...defaultProps({ onExecutionModeChange })} />);
        fireEvent.change(screen.getByRole('combobox', { name: 'Agent execution mode' }), {
            target: { value: 'preview' },
        });
        expect(onExecutionModeChange).toHaveBeenCalledWith('preview');
    });

    it('Think toggle fires onToggleReasoning', () => {
        const onToggleReasoning = vi.fn();
        render(<ChatComposer {...defaultProps({ onToggleReasoning })} />);
        fireEvent.click(screen.getByRole('button', { name: /think/i }));
        expect(onToggleReasoning).toHaveBeenCalledTimes(1);
    });

    it('Think is a toggle whose pressed state follows enableReasoning', () => {
        const { rerender } = render(<ChatComposer {...defaultProps({ enableReasoning: false })} />);
        expect(screen.getByRole('button', { name: 'Think' })).toHaveAttribute('aria-pressed', 'false');

        rerender(<ChatComposer {...defaultProps({ enableReasoning: true })} />);
        expect(screen.getByRole('button', { name: 'Think' })).toHaveAttribute('aria-pressed', 'true');
    });

    it('execution mode selection is disabled when generating', () => {
        render(<ChatComposer {...defaultProps({ isGenerating: true })} />);
        expect(screen.getByRole('combobox', { name: 'Agent execution mode' })).toBeDisabled();
    });

    it('Think toggle is disabled when generating', () => {
        render(<ChatComposer {...defaultProps({ isGenerating: true })} />);
        expect(screen.getByRole('button', { name: /think/i })).toBeDisabled();
    });
});

describe('ChatComposer — button title attributes', () => {
    it('action button has no title when not generating', () => {
        render(<ChatComposer {...defaultProps({ inputValue: 'hello' })} />);
        expect(screen.getByRole('button', { name: 'Send message' })).not.toHaveAttribute('title');
    });

    it('action button has "Stop Generation" title when generating', () => {
        render(<ChatComposer {...defaultProps({ isGenerating: true })} />);
        expect(screen.getByRole('button', { name: 'Stop generation' })).toHaveAttribute('title', 'Stop Generation');
    });
});
