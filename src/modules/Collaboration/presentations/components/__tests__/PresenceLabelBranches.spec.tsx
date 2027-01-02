import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { PresenceLabel } from '../PresenceLabel';

describe('PresenceLabel — rendering', () => {
    it('renders the name text', () => {
        render(<PresenceLabel name="Alice" color="#ff0000" edge="top" left={10} />);
        expect(screen.getByText('Alice')).toBeInTheDocument();
    });

    it('passes the peer color into the color-mix pill background', () => {
        render(<PresenceLabel name="Bob" color="#00ff00" edge="top" left={5} />);
        const label = screen.getByText('Bob');
        expect(label.style.getPropertyValue('--presence-color')).toBe('#00ff00');
        expect(label.className).toContain('bg-[color:color-mix(in_oklab,var(--presence-color)_82%,#000)]');
    });
});

describe('PresenceLabel — edge positioning and corners', () => {
    it('uses top-0 and bottom-right corner radius for edge="top"', () => {
        render(<PresenceLabel name="A" color="#fff" edge="top" left={0} />);
        const label = screen.getByText('A');
        expect(label).toHaveClass('top-0', 'rounded-br-[3px]', 'px-[5px]', 'text-[11px]', 'leading-[15px]');
    });

    it('uses bottom-0 and top-right corner radius for edge="bottom"', () => {
        render(<PresenceLabel name="A" color="#fff" edge="bottom" left={0} />);
        const label = screen.getByText('A');
        expect(label).toHaveClass('bottom-0', 'rounded-tr-[3px]', 'px-[5px]', 'text-[11px]', 'leading-[15px]');
    });

    it('positions the pill flush at left', () => {
        render(<PresenceLabel name="A" color="#fff" edge="top" left={10} />);
        const label = screen.getByText('A');
        expect(label.style.left).toBe('10px');
    });
});
