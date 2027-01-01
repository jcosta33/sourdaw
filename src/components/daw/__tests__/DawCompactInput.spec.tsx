import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { DawCompactInput } from '../DawCompactInput';

describe('DawCompactInput', () => {
    it('should render input with size and align classes', () => {
        render(<DawCompactInput size="micro" align="center" monospace defaultValue="1" aria-label="v" />);
        const input = screen.getByRole('textbox', { name: 'v' });
        expect(input).toHaveClass('h-6');
        expect(input).toHaveClass('text-center');
        expect(input).toHaveClass('font-mono');
    });

    it('draws the sidebar size 26px high with its own corners and paddings', () => {
        render(<DawCompactInput size="sidebar" aria-label="v" />);

        expect(screen.getByRole('textbox', { name: 'v' })).toHaveClass(
            'h-[26px]',
            'rounded-sm',
            'py-0',
            'pl-[9px]',
            'pr-[7px]',
            'text-xs'
        );
    });

    it('inherits typography and drops box padding when size is inherit', () => {
        render(<DawCompactInput size="inherit" aria-label="v" />);
        const input = screen.getByRole('textbox', { name: 'v' });
        expect(input).toHaveClass(
            'h-auto',
            'p-0',
            'text-[length:inherit]',
            'leading-[inherit]',
            '[font-weight:inherit]',
            'daw-recess',
            'min-w-0'
        );
        expect(input).not.toHaveClass('h-8', 'h-6', 'px-[13px]', 'py-[5px]', 'text-sm', 'text-xs');
    });

    it('keeps inline surface classes and drops text-[11px] when size is inherit', () => {
        render(<DawCompactInput size="inherit" variant="inline" aria-label="v" />);
        const input = screen.getByRole('textbox', { name: 'v' });
        expect(input).toHaveClass('bg-transparent', 'text-inherit', 'min-h-5');
        expect(input).not.toHaveClass('text-[11px]');
    });
});
