import { createRef } from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { ChatComposer } from '../ChatComposer';

describe('ChatComposer', () => {
    it('should render', () => {
        const textareaRef = createRef<HTMLTextAreaElement>();
        render(
            <ChatComposer
                executionMode="explain"
                executionModes={['explain', 'plan', 'preview', 'apply', 'macro']}
                enableReasoning={false}
                isGenerating={false}
                inputValue="hello"
                textareaRef={textareaRef}
                onChange={vi.fn()}
                onKeyDown={vi.fn()}
                onExecutionModeChange={vi.fn()}
                onToggleReasoning={vi.fn()}
                onSend={vi.fn()}
                onStop={vi.fn()}
                llmAvailable
                isCheckingLlmAvailability={false}
            />
        );
        expect(screen.getByRole('textbox')).toHaveValue('hello');
        expect(screen.getByRole('combobox', { name: 'Agent execution mode' })).toHaveValue('explain');
    });

    it('labels apply "Apply directly" while the stored mode stays apply', () => {
        const textareaRef = createRef<HTMLTextAreaElement>();
        const onExecutionModeChange = vi.fn();
        render(
            <ChatComposer
                executionMode="explain"
                executionModes={['explain', 'plan', 'preview', 'apply', 'macro']}
                enableReasoning={false}
                isGenerating={false}
                inputValue=""
                textareaRef={textareaRef}
                onChange={vi.fn()}
                onKeyDown={vi.fn()}
                onExecutionModeChange={onExecutionModeChange}
                onToggleReasoning={vi.fn()}
                onSend={vi.fn()}
                onStop={vi.fn()}
                llmAvailable
                isCheckingLlmAvailability={false}
            />
        );

        const select = screen.getByRole('combobox', { name: 'Agent execution mode' });
        expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
            'Explain',
            'Plan',
            'Preview',
            'Apply directly',
            'Macro',
        ]);
        expect(screen.getByRole('option', { name: 'Apply directly' })).toHaveValue('apply');

        fireEvent.change(select, { target: { value: 'apply' } });
        expect(onExecutionModeChange).toHaveBeenCalledWith('apply');
    });

    it.each([
        { state: 'idle', inputValue: '', isGenerating: false, name: 'Send message', disabled: true },
        { state: 'ready to send', inputValue: 'hello', isGenerating: false, name: 'Send message', disabled: false },
        { state: 'generating', inputValue: '', isGenerating: true, name: 'Stop generation', disabled: false },
    ])('draws the $state send button as a ghost icon button', ({ inputValue, isGenerating, name, disabled }) => {
        render(
            <ChatComposer
                executionMode="explain"
                executionModes={['explain']}
                enableReasoning={false}
                isGenerating={isGenerating}
                inputValue={inputValue}
                textareaRef={createRef<HTMLTextAreaElement>()}
                onChange={vi.fn()}
                onKeyDown={vi.fn()}
                onExecutionModeChange={vi.fn()}
                onToggleReasoning={vi.fn()}
                onSend={vi.fn()}
                onStop={vi.fn()}
                llmAvailable
                isCheckingLlmAvailability={false}
            />
        );

        const button = screen.getByRole('button', { name });
        expect(button).toHaveAttribute('data-variant', 'ghost');
        expect(button).toHaveAttribute('data-size', 'icon-sm');
        expect(button.hasAttribute('disabled')).toBe(disabled);
    });
});
