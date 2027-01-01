import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { render, screen, fireEvent, createEvent } from '@testing-library/react';
import { compile } from 'tailwindcss';
import { describe, it, expect, vi } from 'vitest';

import { parseStylesheet } from '#/styles/testing/mainStylesheetRules';
import { readStylesheet } from '#/styles/testing/readStylesheet';

import { Input } from '../input';

describe('Input', () => {
    it('should render with data-slot and forward value changes', () => {
        const onChange = vi.fn();
        render(<Input aria-label="Test input" onChange={onChange} />);
        const input = screen.getByRole('textbox', { name: 'Test input' });
        expect(input).toHaveAttribute('data-slot', 'input');
        fireEvent.change(input, { target: { value: 'hello' } });
        expect(onChange).toHaveBeenCalled();
    });

    it('keeps a disabled input value at secondary text colour, not opacity', () => {
        render(<Input disabled aria-label="Locked" />);
        const input = screen.getByRole('textbox', { name: 'Locked' });
        expect(input).toHaveClass('disabled:text-text-secondary');
        expect(input.className).not.toMatch(/opacity-/u);
    });

    it('takes the system grey when disabled under forced colours, in both input looks', () => {
        render(
            <>
                <Input disabled aria-label="Default locked" />
                <Input variant="inline" disabled aria-label="Inline locked" />
            </>
        );

        expect(screen.getByRole('textbox', { name: 'Default locked' })).toHaveClass(
            'forced-colors:disabled:text-[GrayText]'
        );
        expect(screen.getByRole('textbox', { name: 'Inline locked' })).toHaveClass(
            'forced-colors:disabled:text-[GrayText]'
        );
    });

    it('should pass type through to the native input', () => {
        render(<Input type="number" aria-label="Num" />);
        expect(screen.getByRole('spinbutton', { name: 'Num' })).toHaveAttribute('type', 'number');
    });

    it.each(['text', 'number'])('preserves composition and forwards other keys for %s inputs', (type) => {
        const parentKeyDown = vi.fn();
        const onKeyDown = vi.fn();
        render(
            <div onKeyDown={parentKeyDown}>
                <Input type={type} aria-label="Editor" onKeyDown={onKeyDown} />
            </div>
        );
        const input = screen.getByLabelText('Editor');
        const composingEnter = createEvent.keyDown(input, {
            key: 'Enter',
            isComposing: true,
            bubbles: true,
            cancelable: true,
        });
        fireEvent(input, composingEnter);
        expect(onKeyDown).not.toHaveBeenCalled();
        expect(parentKeyDown).not.toHaveBeenCalled();
        expect(composingEnter.defaultPrevented).toBe(false);
        fireEvent.keyDown(input, { key: 'Enter', isComposing: false });
        fireEvent.keyDown(input, { key: 'ArrowDown', isComposing: true });
        expect(onKeyDown.mock.calls.map(([event]) => event.key)).toEqual(['Enter', 'ArrowDown']);
        expect(parentKeyDown.mock.calls.map(([event]) => event.key)).toEqual(['Enter', 'ArrowDown']);
    });
    it('forwards composition events and leaves keys alone when no key handler is supplied', () => {
        const onCompositionStart = vi.fn();
        const onCompositionEnd = vi.fn();
        const parentKeyDown = vi.fn();
        render(
            <div onKeyDown={parentKeyDown}>
                <Input
                    aria-label="Editor"
                    onCompositionStart={onCompositionStart}
                    onCompositionEnd={onCompositionEnd}
                />
            </div>
        );
        const input = screen.getByLabelText('Editor');
        fireEvent.compositionStart(input);
        fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
        fireEvent.compositionEnd(input);
        expect(onCompositionStart).toHaveBeenCalledOnce();
        expect(onCompositionEnd).toHaveBeenCalledOnce();
        expect(parentKeyDown).toHaveBeenCalledOnce();
    });
    it('keeps composing Enter away from handlers on an inline input', () => {
        const onKeyDown = vi.fn();
        render(<Input variant="inline" aria-label="Name" onKeyDown={onKeyDown} />);
        const input = screen.getByRole('textbox', { name: 'Name' });

        fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
        expect(onKeyDown).not.toHaveBeenCalled();
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(onKeyDown).toHaveBeenCalledOnce();
    });

    it('draws an inline input with no surface and keeps an invalid value marked', () => {
        render(<Input variant="inline" aria-label="Name" aria-invalid />);

        const input = screen.getByRole('textbox', { name: 'Name' });
        expect(input).toHaveClass('bg-transparent', 'text-inherit', 'focus-visible:not-aria-invalid:border-ring');
        expect(input).toHaveClass('aria-invalid:border-destructive', 'min-h-5');
        expect(input).not.toHaveClass('daw-inset-surface');
        expect(input).not.toHaveClass('daw-recess');
        expect(input).not.toHaveAttribute('variant');
    });

    // jsdom loads no stylesheet, so the input's own classes are compiled and matched against the focused field.
    it('draws a dashed box on a focused inline input under forced colours, after the rule that drops it', async () => {
        const stylesDirectory = resolve(process.cwd(), 'src/styles');
        const tailwindStylesheet = resolve(process.cwd(), 'node_modules/tailwindcss/index.css');
        const compiler = await compile(readStylesheet('src/styles/main.css'), {
            base: stylesDirectory,
            loadStylesheet: (id, base) => {
                const path = id === 'tailwindcss' ? tailwindStylesheet : resolve(base, id);
                return Promise.resolve({ path, base: dirname(path), content: readFileSync(path, 'utf8') });
            },
        });
        render(<Input variant="inline" aria-label="Name" />);
        const input = screen.getByRole('textbox', { name: 'Name' });
        input.focus();

        const classes = Array.from(input.classList);
        const own = classes.map((className) => `.${className.replaceAll(/[^\w-]/gu, (character) => `\\${character}`)}`);
        const applied = parseStylesheet(compiler.build(classes)).filter(
            ({ selector }) =>
                own.some((plain) => selector === plain || selector.startsWith(`${plain}:`)) && input.matches(selector)
        );
        const declared = applied.flatMap(({ declarations, conditional }) =>
            declarations.map((declaration) => ({ ...declaration, conditional }))
        );
        const outlines = declared.filter(({ property }) => property === 'outline' || property === 'outline-style');

        expect(outlines).toEqual([
            { property: 'outline-style', value: 'none', conditional: [] },
            { property: 'outline', value: '2px dashed CanvasText', conditional: ['@media (forced-colors: active)'] },
        ]);
    });
});
