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
            />
        );
        expect(screen.getByRole('textbox')).toHaveValue('hello');
        expect(screen.getByRole('combobox', { name: 'Agent execution mode' })).toHaveValue('explain');
    });

    it('renders mode select with DawCompactSelect classes and handles mode change', () => {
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
            />
        );

        const select = screen.getByRole('combobox', { name: 'Agent execution mode' });
        expect(select).toBeInTheDocument();
        expect(select).toHaveClass('h-5', 'daw-recess');

        fireEvent.change(select, { target: { value: 'apply' } });
        expect(onExecutionModeChange).toHaveBeenCalledWith('apply');
    });

    it.each([
        { state: 'idle', inputValue: '', isGenerating: false, variant: 'default', muted: true },
        { state: 'ready to send', inputValue: 'hello', isGenerating: false, variant: 'default', muted: false },
        { state: 'generating', inputValue: '', isGenerating: true, variant: 'destructive', muted: false },
    ])('draws the $state send button as a plain $variant key', ({ inputValue, isGenerating, variant, muted }) => {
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
            />
        );

        // The composer's only buttons are the reasoning toggle and, after it, send or stop.
        const [, button] = screen.getAllByRole('button');
        expect(button).toHaveAttribute('data-variant', variant);
        expect(button).toHaveClass('daw-key');
        // The shared key's radio rules name `bg-none`; they apply to no button without that role.
        expect(button).not.toHaveAttribute('role', 'radio');
        expect(button?.className.replaceAll(/\[&\[role=radio\][^\s]*/gu, '')).not.toMatch(/(?:^|\s|:)(?:bg|shadow)-/u);
        expect(button?.classList.contains('text-muted-foreground')).toBe(muted);
    });
});
