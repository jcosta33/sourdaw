import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { Input } from '../input';

const DEFAULT_CLASS_NAME = [
    'daw-recess h-8 w-full min-w-0 rounded-sm px-[13px] py-[5px] text-sm text-text-primary transition-[color,box-shadow,border-color,filter] outline-none selection:bg-lit/30 selection:text-text-primary file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-text-tertiary disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50',
    FORCED_EDGE_CLASS_NAME,
    'focus-visible:ring-1 focus-visible:ring-ring',
    'aria-invalid:ring-1 aria-invalid:ring-destructive/70',
].join(' ');

const INLINE_CLASS_NAME = [
    'h-full min-h-5 w-full min-w-0 border-b border-transparent bg-transparent p-0 text-[11px] text-inherit outline-none selection:bg-lit/30 selection:text-text-primary placeholder:text-text-tertiary disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50',
    'focus-visible:not-aria-invalid:border-current',
    'aria-invalid:border-destructive focus-visible:aria-invalid:shadow-[inset_0_-1px_0_var(--color-destructive)]',
].join(' ');

describe('the flat Input', () => {
    function renderFlat(): HTMLElement {
        render(<Input variant="flat" aria-label="Name" />);
        return screen.getByRole('textbox', { name: 'Name' });
    }

    it('lies flat with an inset resting line in place of the recess and a border', () => {
        const field = renderFlat();

        expect(field).toHaveClass('bg-transparent', 'inset-ring-1', 'inset-ring-(--color-edge-sheet)');
        expect(field).not.toHaveClass('daw-recess');
        expect(field.className).not.toMatch(/(^| )border(-\d)?( |$)/);
    });

    it('keeps the size, focus ring and invalid ring of the default field', () => {
        expect(renderFlat()).toHaveClass(
            'h-8',
            'px-[13px]',
            'py-[5px]',
            'text-sm',
            'focus-visible:ring-1',
            'focus-visible:ring-ring',
            'aria-invalid:ring-1',
            'aria-invalid:ring-destructive/70'
        );
    });

    it('has an edge in forced colours', () => {
        expect(renderFlat()).toHaveClass(...FORCED_EDGE_CLASS_NAME.split(' '));
    });
});

describe('Input variants that the flat field leaves alone', () => {
    it('renders the default field with exactly its recessed classes', () => {
        render(<Input aria-label="Name" />);

        expect(screen.getByRole('textbox', { name: 'Name' }).className).toBe(DEFAULT_CLASS_NAME);
    });

    it('renders the inline field with exactly its underline classes', () => {
        render(<Input variant="inline" aria-label="Name" />);

        expect(screen.getByRole('textbox', { name: 'Name' }).className).toBe(INLINE_CLASS_NAME);
    });
});
