import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { utilityBody } from '#/styles/testing/controlSurfaces';

import { MechanicalSwitch } from '../MechanicalSwitch';

describe('MechanicalSwitch', () => {
    it('should toggle via switch role', () => {
        const onChange = vi.fn();
        render(<MechanicalSwitch checked={false} onChange={onChange} label="Power" />);
        const sw = screen.getByRole('switch');
        expect(sw).toHaveAttribute('aria-checked', 'false');
        fireEvent.click(sw);
        expect(onChange).toHaveBeenCalledWith(true);
        expect(screen.getByText('Power')).toBeInTheDocument();
    });

    it('should render checked state and toggle off', () => {
        const onChange = vi.fn();
        render(<MechanicalSwitch checked={true} onChange={onChange} label="On" />);
        const sw = screen.getByRole('switch');
        expect(sw).toHaveAttribute('aria-checked', 'true');
        fireEvent.click(sw);
        expect(onChange).toHaveBeenCalledWith(false);
    });

    it('should render without label', () => {
        const { container } = render(<MechanicalSwitch checked={false} onChange={vi.fn()} />);
        expect(container.querySelector('span')).toBeNull();
    });

    it('should apply size variants', () => {
        const { rerender, container } = render(<MechanicalSwitch checked={false} onChange={vi.fn()} size="sm" />);
        expect(screen.getByRole('switch')).toHaveClass('w-4');
        rerender(<MechanicalSwitch checked={false} onChange={vi.fn()} size="md" />);
        expect(screen.getByRole('switch')).toHaveClass('w-6');
        rerender(<MechanicalSwitch checked={false} onChange={vi.fn()} size="lg" />);
        expect(screen.getByRole('switch')).toHaveClass('w-8');
        expect(container.firstChild).toHaveClass('flex');
    });

    it.each([
        ['sm', 'translate-y-[5px]', 'top-1', 'h-4', ['before:left-1.5', 'before:top-[22px]']],
        ['md', 'translate-y-2', 'top-1.5', 'h-6', ['before:left-2.5', 'before:top-[33px]']],
        ['lg', 'translate-y-[11px]', 'top-1.5', 'h-[29px]', ['before:left-3.5', 'before:top-[39px]']],
    ] as const)('slides the %s cap up off its bulb when on', (size, off, place, height, bulb) => {
        const { rerender } = render(<MechanicalSwitch checked={false} onChange={vi.fn()} size={size} />);
        const track = screen.getByRole('switch');
        const cap = track.firstElementChild;

        expect(cap).toHaveClass('daw-cap', 'inset-x-0.5', height, place, off);
        expect(track).not.toHaveClass('before:daw-bulb');

        rerender(<MechanicalSwitch checked onChange={vi.fn()} size={size} />);

        expect(cap).toHaveClass(place);
        expect(cap).not.toHaveClass(off);
        expect(track).toHaveClass('before:daw-bulb', ...bulb);
    });

    it('slides the cap in 100ms, and jumps it under reduced motion', () => {
        render(<MechanicalSwitch checked={false} onChange={vi.fn()} />);

        expect(screen.getByRole('switch').firstElementChild).toHaveClass(
            'transition-transform',
            'duration-100',
            'motion-reduce:transition-none'
        );
    });

    it('rings the switch under keyboard focus', () => {
        render(<MechanicalSwitch checked={false} onChange={vi.fn()} />);

        expect(screen.getByRole('switch')).toHaveClass('focus-visible:ring-1', 'focus-visible:ring-border-focus');
    });

    it('lays the line across the slide, and draws it as a fill in forced colours', () => {
        render(<MechanicalSwitch checked={false} onChange={vi.fn()} />);
        const track = screen.getByRole('switch');

        expect(track).toHaveClass('forced-colors:after:border', 'forced-colors:after:border-[CanvasText]');
        expect(track.firstElementChild).toHaveClass(
            'daw-cap-line-lying',
            'forced-colors:bg-[Canvas]',
            'forced-colors:after:bg-[CanvasText]',
            'forced-colors:after:h-px'
        );
        expect(utilityBody('daw-cap-line-lying')).toContain('--cap-line-turn: 180deg;');
    });
});
