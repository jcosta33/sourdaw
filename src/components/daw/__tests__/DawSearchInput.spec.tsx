import { createRef, useState } from 'react';

import { createEvent, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DawSearchInput } from '../DawSearchInput';

describe('DawSearchInput', () => {
    it('renders with search icon, placeholder, and ARIA label', () => {
        const { container } = render(
            <DawSearchInput value="" onChange={vi.fn()} placeholder="Search presets..." aria-label="Search presets" />
        );

        const input = screen.getByRole('searchbox', { name: 'Search presets' });
        expect(input).toBeInTheDocument();
        expect(input).toHaveAttribute('placeholder', 'Search presets...');

        const icon = container.querySelector('svg');
        expect(icon).toBeInTheDocument();
        expect(icon).toHaveAttribute('aria-hidden', 'true');
        expect(screen.queryByRole('button', { name: 'Clear search' })).not.toBeInTheDocument();
    });

    it('fires onChange when user types into the input', () => {
        const onChange = vi.fn();
        render(<DawSearchInput value="" onChange={onChange} aria-label="Search" />);

        const input = screen.getByRole('searchbox', { name: 'Search' });
        fireEvent.change(input, { target: { value: 'sourdough' } });

        expect(onChange).toHaveBeenCalledTimes(1);
        expect(onChange).toHaveBeenCalledWith('sourdough');
    });

    it('shows clear button when value is non-empty and hides it when empty', () => {
        const { rerender } = render(<DawSearchInput value="" onChange={vi.fn()} aria-label="Search" />);
        expect(screen.queryByRole('button', { name: 'Clear search' })).not.toBeInTheDocument();

        rerender(<DawSearchInput value="active query" onChange={vi.fn()} aria-label="Search" />);
        expect(screen.getByRole('button', { name: 'Clear search' })).toBeInTheDocument();

        rerender(<DawSearchInput value="" onChange={vi.fn()} aria-label="Search" />);
        expect(screen.queryByRole('button', { name: 'Clear search' })).not.toBeInTheDocument();
    });

    it('clicking clear button calls onChange("") and onClear', () => {
        const onChange = vi.fn();
        const onClear = vi.fn();

        render(<DawSearchInput value="ferment" onChange={onChange} onClear={onClear} aria-label="Search" />);

        const clearButton = screen.getByRole('button', { name: 'Clear search' });
        fireEvent.click(clearButton);

        expect(onChange).toHaveBeenCalledTimes(1);
        expect(onChange).toHaveBeenCalledWith('');
        expect(onClear).toHaveBeenCalledTimes(1);
    });

    it('returns focus to the input when clicking clear removes the button', () => {
        const ControlledSearch = () => {
            const [value, setValue] = useState('ferment');
            return <DawSearchInput value={value} onChange={setValue} aria-label="Search" />;
        };

        render(<ControlledSearch />);

        const input = screen.getByRole('searchbox', { name: 'Search' });
        const clearButton = screen.getByRole('button', { name: 'Clear search' });
        clearButton.focus();
        expect(clearButton).toHaveFocus();

        fireEvent.click(clearButton);

        expect(screen.queryByRole('button', { name: 'Clear search' })).not.toBeInTheDocument();
        expect(input).toHaveFocus();
    });

    it('forwards an object ref to the input and still focuses it when clicking clear', () => {
        const inputRef = createRef<HTMLInputElement>();

        render(<DawSearchInput ref={inputRef} value="ferment" onChange={vi.fn()} aria-label="Search" />);

        const input = screen.getByRole('searchbox', { name: 'Search' });
        expect(inputRef.current).toBe(input);

        const clearButton = screen.getByRole('button', { name: 'Clear search' });
        clearButton.focus();
        fireEvent.click(clearButton);

        expect(input).toHaveFocus();
    });

    it('forwards a callback ref to the input and still focuses it when clicking clear', () => {
        const callbackRef = vi.fn();

        render(<DawSearchInput ref={callbackRef} value="ferment" onChange={vi.fn()} aria-label="Search" />);

        const input = screen.getByRole('searchbox', { name: 'Search' });
        expect(callbackRef).toHaveBeenCalledWith(input);

        const clearButton = screen.getByRole('button', { name: 'Clear search' });
        clearButton.focus();
        fireEvent.click(clearButton);

        expect(input).toHaveFocus();
    });

    it('does not call input.focus when Escape clears a non-empty value', () => {
        const onChange = vi.fn();
        const onClear = vi.fn();

        render(<DawSearchInput value="starter" onChange={onChange} onClear={onClear} aria-label="Search" />);

        const input = screen.getByRole('searchbox', { name: 'Search' });
        const focusSpy = vi.spyOn(input, 'focus');

        fireEvent.keyDown(input, { key: 'Escape' });

        expect(onChange).toHaveBeenCalledWith('');
        expect(onClear).toHaveBeenCalledTimes(1);
        expect(focusSpy).not.toHaveBeenCalled();
    });

    it('enlarges the clear button hit area to at least 24x24 without expanding layout', () => {
        render(<DawSearchInput value="ferment" onChange={vi.fn()} aria-label="Search" />);

        const clearButton = screen.getByRole('button', { name: 'Clear search' });
        expect(clearButton).toHaveClass('relative', 'after:absolute', 'after:-inset-1', "after:content-['']");
    });

    it('pressing Escape when focused and non-empty calls onChange("") and onClear', () => {
        const onChange = vi.fn();
        const onClear = vi.fn();
        const onKeyDown = vi.fn();

        render(
            <DawSearchInput
                value="starter"
                onChange={onChange}
                onClear={onClear}
                onKeyDown={onKeyDown}
                aria-label="Search"
            />
        );

        const input = screen.getByRole('searchbox', { name: 'Search' });
        fireEvent.keyDown(input, { key: 'Escape' });

        expect(onChange).toHaveBeenCalledTimes(1);
        expect(onChange).toHaveBeenCalledWith('');
        expect(onClear).toHaveBeenCalledTimes(1);
        expect(onKeyDown).toHaveBeenCalledTimes(1);
    });

    it('pressing Escape when empty does not trigger onChange or onClear', () => {
        const onChange = vi.fn();
        const onClear = vi.fn();
        const onKeyDown = vi.fn();

        render(
            <DawSearchInput value="" onChange={onChange} onClear={onClear} onKeyDown={onKeyDown} aria-label="Search" />
        );

        const input = screen.getByRole('searchbox', { name: 'Search' });
        fireEvent.keyDown(input, { key: 'Escape' });

        expect(onChange).not.toHaveBeenCalled();
        expect(onClear).not.toHaveBeenCalled();
        expect(onKeyDown).toHaveBeenCalledTimes(1);
    });

    it('renders with size="micro" and size="sm"', () => {
        const { container, rerender } = render(
            <DawSearchInput value="" onChange={vi.fn()} size="sm" aria-label="Search" />
        );

        const wrapper = container.firstChild as HTMLElement;
        const input = screen.getByRole('searchbox', { name: 'Search' });
        const icon = container.querySelector('svg');

        expect(wrapper).toHaveClass('h-7', 'gap-1.5', 'px-[9px]', 'py-px');
        expect(input).toHaveClass('text-compact');
        expect(icon).toHaveClass('size-3.5');

        rerender(<DawSearchInput value="" onChange={vi.fn()} size="micro" aria-label="Search" />);

        expect(wrapper).toHaveClass('h-6', 'gap-1', 'px-[7px]', 'py-px');
        expect(input).toHaveClass('text-dense');
        expect(icon).toHaveClass('size-3');
    });

    it('renders with variant="ghost" and variant="default"', () => {
        const { container, rerender } = render(
            <DawSearchInput value="" onChange={vi.fn()} variant="default" aria-label="Search" />
        );

        const wrapper = container.firstChild as HTMLElement;
        expect(wrapper).toHaveClass('rounded-sm', 'daw-recess');

        rerender(<DawSearchInput value="" onChange={vi.fn()} variant="ghost" aria-label="Search" />);

        expect(wrapper).toHaveClass('bg-transparent', 'border-transparent');
    });

    it('shows a focused default box as an outline on its container under forced colours', () => {
        const { container } = render(<DawSearchInput value="" onChange={vi.fn()} aria-label="Search" />);

        const wrapper = container.firstChild as HTMLElement;
        expect(wrapper).toHaveClass(
            'forced-colors:focus-within:outline-2',
            'forced-colors:focus-within:-outline-offset-2',
            'forced-colors:focus-within:outline-[CanvasText]'
        );
    });

    it('shows a focused ghost box as an outline on its container under forced colours', () => {
        const { container } = render(
            <DawSearchInput value="" onChange={vi.fn()} variant="ghost" aria-label="Search" />
        );

        const wrapper = container.firstChild as HTMLElement;
        expect(wrapper).toHaveClass(
            'forced-colors:focus-within:outline-solid',
            'forced-colors:focus-within:outline-2',
            'forced-colors:focus-within:-outline-offset-2',
            'forced-colors:focus-within:outline-[CanvasText]'
        );
        expect(wrapper.classList).not.toContain('forced-colors:outline-solid');
    });

    it('forwards additional HTML attributes (id, data-testid, disabled, etc.) to the input', () => {
        render(
            <DawSearchInput
                value=""
                onChange={vi.fn()}
                id="search-element"
                data-testid="search-input"
                disabled
                aria-label="Search input"
            />
        );

        const input = screen.getByTestId('search-input');
        expect(input).toHaveAttribute('id', 'search-element');
        expect(input).toBeDisabled();
    });

    it('merges containerClassName and className onto the container element', () => {
        const { container } = render(
            <DawSearchInput
                value=""
                onChange={vi.fn()}
                containerClassName="custom-container"
                className="extra-class"
                inputClassName="custom-input"
                aria-label="Search"
            />
        );

        const wrapper = container.firstChild as HTMLElement;
        expect(wrapper).toHaveClass('custom-container', 'extra-class');

        const input = screen.getByRole('searchbox', { name: 'Search' });
        expect(input).toHaveClass('custom-input');
    });

    it('preserves query and stops propagation when Escape cancels an active IME composition', () => {
        const onClear = vi.fn();
        const onKeyDown = vi.fn();
        const parentKeyDown = vi.fn();
        const ControlledSearch = () => {
            const [value, setValue] = useState('ferment');
            return (
                <div onKeyDown={parentKeyDown}>
                    <DawSearchInput
                        value={value}
                        onChange={setValue}
                        onClear={onClear}
                        onKeyDown={onKeyDown}
                        aria-label="Search"
                    />
                </div>
            );
        };

        render(<ControlledSearch />);

        const input = screen.getByRole('searchbox', { name: 'Search' });
        const composingEscape = createEvent.keyDown(input, {
            key: 'Escape',
            isComposing: true,
            bubbles: true,
            cancelable: true,
        });
        fireEvent(input, composingEscape);

        expect(input).toHaveValue('ferment');
        expect(onClear).not.toHaveBeenCalled();
        expect(onKeyDown).not.toHaveBeenCalled();
        expect(composingEscape.defaultPrevented).toBe(false);
        expect(parentKeyDown).not.toHaveBeenCalled();

        fireEvent.keyDown(input, { key: 'Escape' });

        expect(input).toHaveValue('');
        expect(onClear).toHaveBeenCalledTimes(1);
    });

    it('preserves query and stops propagation for Safari/WebKit keyCode 229 Escape', () => {
        const onClear = vi.fn();
        const onKeyDown = vi.fn();
        const parentKeyDown = vi.fn();
        const ControlledSearch = () => {
            const [value, setValue] = useState('ferment');
            return (
                <div onKeyDown={parentKeyDown}>
                    <DawSearchInput
                        value={value}
                        onChange={setValue}
                        onClear={onClear}
                        onKeyDown={onKeyDown}
                        aria-label="Search"
                    />
                </div>
            );
        };

        render(<ControlledSearch />);

        const input = screen.getByRole('searchbox', { name: 'Search' });
        const imeEscape = createEvent.keyDown(input, {
            key: 'Escape',
            isComposing: false,
            keyCode: 229,
            bubbles: true,
            cancelable: true,
        });
        fireEvent(input, imeEscape);

        expect(input).toHaveValue('ferment');
        expect(onClear).not.toHaveBeenCalled();
        expect(onKeyDown).not.toHaveBeenCalled();
        expect(imeEscape.defaultPrevented).toBe(false);
        expect(parentKeyDown).not.toHaveBeenCalled();

        fireEvent.keyDown(input, { key: 'Escape', keyCode: 27 });

        expect(input).toHaveValue('');
        expect(onClear).toHaveBeenCalledTimes(1);
    });

    it('tracks compositionstart and compositionend even when isComposing is false and keyCode is 27', () => {
        const onClear = vi.fn();
        const onKeyDown = vi.fn();
        const onCompositionStart = vi.fn();
        const onCompositionEnd = vi.fn();
        const parentKeyDown = vi.fn();
        const ControlledSearch = () => {
            const [value, setValue] = useState('ferment');
            return (
                <div onKeyDown={parentKeyDown}>
                    <DawSearchInput
                        value={value}
                        onChange={setValue}
                        onClear={onClear}
                        onKeyDown={onKeyDown}
                        onCompositionStart={onCompositionStart}
                        onCompositionEnd={onCompositionEnd}
                        aria-label="Search"
                    />
                </div>
            );
        };

        render(<ControlledSearch />);

        const input = screen.getByRole('searchbox', { name: 'Search' });
        fireEvent.compositionStart(input);
        expect(onCompositionStart).toHaveBeenCalledTimes(1);

        const composingEscape = createEvent.keyDown(input, {
            key: 'Escape',
            isComposing: false,
            keyCode: 27,
            bubbles: true,
            cancelable: true,
        });
        fireEvent(input, composingEscape);

        expect(input).toHaveValue('ferment');
        expect(onClear).not.toHaveBeenCalled();
        expect(onKeyDown).not.toHaveBeenCalled();
        expect(composingEscape.defaultPrevented).toBe(false);
        expect(parentKeyDown).not.toHaveBeenCalled();

        fireEvent.compositionEnd(input);
        expect(onCompositionEnd).toHaveBeenCalledTimes(1);

        fireEvent.keyDown(input, { key: 'Escape', isComposing: false, keyCode: 27 });

        expect(input).toHaveValue('');
        expect(onClear).toHaveBeenCalledTimes(1);
    });

    it('stops propagation for composing Escape when value is empty', () => {
        const onKeyDown = vi.fn();
        const parentKeyDown = vi.fn();

        render(
            <div onKeyDown={parentKeyDown}>
                <DawSearchInput value="" onChange={vi.fn()} onKeyDown={onKeyDown} aria-label="Search" />
            </div>
        );

        const input = screen.getByRole('searchbox', { name: 'Search' });
        const composingEscape = createEvent.keyDown(input, {
            key: 'Escape',
            isComposing: true,
            bubbles: true,
            cancelable: true,
        });
        fireEvent(input, composingEscape);

        expect(onKeyDown).not.toHaveBeenCalled();
        expect(parentKeyDown).not.toHaveBeenCalled();
        expect(composingEscape.defaultPrevented).toBe(false);
    });

    it('does not invoke a document bubble keydown listener on composing Escape', () => {
        const documentKeyDown = vi.fn();

        render(<DawSearchInput value="" onChange={vi.fn()} aria-label="Search" />);

        document.addEventListener('keydown', documentKeyDown);
        try {
            const input = screen.getByRole('searchbox', { name: 'Search' });
            const composingEscape = createEvent.keyDown(input, {
                key: 'Escape',
                isComposing: true,
                bubbles: true,
                cancelable: true,
            });
            fireEvent(input, composingEscape);

            expect(documentKeyDown).not.toHaveBeenCalled();
            expect(composingEscape.defaultPrevented).toBe(false);
        } finally {
            document.removeEventListener('keydown', documentKeyDown);
        }
    });

    it('resets composition tracking on blur so a later non-composing Escape still clears', () => {
        const onClear = vi.fn();
        const onBlur = vi.fn();
        const ControlledSearch = () => {
            const [value, setValue] = useState('ferment');
            return (
                <DawSearchInput
                    value={value}
                    onChange={setValue}
                    onClear={onClear}
                    onBlur={onBlur}
                    aria-label="Search"
                />
            );
        };

        render(<ControlledSearch />);

        const input = screen.getByRole('searchbox', { name: 'Search' });
        fireEvent.compositionStart(input);
        fireEvent.blur(input);
        expect(onBlur).toHaveBeenCalledTimes(1);

        fireEvent.keyDown(input, { key: 'Escape', isComposing: false, keyCode: 27 });

        expect(input).toHaveValue('');
        expect(onClear).toHaveBeenCalledTimes(1);
    });
});
