import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { DawPluginChip } from '../DawPluginChip';

function renderChip(props: Record<string, unknown> = {}) {
    const { container } = render(<DawPluginChip {...props}>Label</DawPluginChip>);
    return container.querySelector('button')!;
}

describe('DawPluginChip — active vs inactive', () => {
    it('active chip has active tone class (amber)', () => {
        const btn = renderChip({ active: true, tone: 'amber' });
        expect(btn.className).toContain('amber');
    });

    it('inactive chip uses semantic surface and text colors', () => {
        const btn = renderChip({ active: false, tone: 'amber' });
        expect(btn).toHaveClass('daw-key');
        expect(btn).not.toHaveClass('daw-key-on');
        expect(btn.className).toContain('text-text-secondary');
        expect(btn.className).not.toContain('accent-amber');
    });
});

describe('DawPluginChip — tone variants', () => {
    it('cyan tone applies cyan classes when active', () => {
        const btn = renderChip({ active: true, tone: 'cyan' });
        expect(btn.className).toContain('accent-cyan');
    });

    it('peach tone applies peach classes when active', () => {
        const btn = renderChip({ active: true, tone: 'peach' });
        expect(btn.className).toContain('accent-peach');
    });

    it('lavender tone applies lavender classes when active', () => {
        const btn = renderChip({ active: true, tone: 'lavender' });
        expect(btn.className).toContain('accent-lavender');
    });

    it('danger tone applies danger classes when active', () => {
        const btn = renderChip({ active: true, tone: 'danger' });
        expect(btn.className).toContain('state-danger');
    });
});

describe('DawPluginChip — size variants', () => {
    it('default size uses the legible metadata role and a 24px minimum height', () => {
        const btn = renderChip();
        expect(btn.style.fontSize).toBe('var(--text-metadata)');
        expect(btn.className).toContain('min-h-6');
    });

    it('size sm uses the label role and a 24px minimum height', () => {
        const btn = renderChip({ size: 'sm' });
        expect(btn.style.fontSize).toBe('var(--text-label)');
        expect(btn.className).toContain('min-h-6');
    });
});

describe('DawPluginChip — shape variants', () => {
    it('default shape renders rounded-sm', () => {
        const btn = renderChip();
        expect(btn.className).toContain('rounded-sm');
    });

    it('shape soft renders rounded-lg', () => {
        const btn = renderChip({ shape: 'soft' });
        expect(btn.className).toContain('rounded-lg');
    });
});

describe('DawPluginChip — caps', () => {
    it('caps=true sets the label in capitals, with no letter spacing', () => {
        const btn = renderChip({ caps: true });
        expect(btn.className).toContain('uppercase');
        expect(btn.className).not.toContain('tracking-');
    });

    it('caps=false omits uppercase', () => {
        const btn = renderChip({ caps: false });
        expect(btn.className).not.toContain('uppercase');
    });
});

describe('DawPluginChip — children and onClick', () => {
    it('renders children text', () => {
        render(<DawPluginChip>Save</DawPluginChip>);
        expect(screen.getByText('Save')).toBeInTheDocument();
    });

    it('fires onClick', () => {
        const onClick = vi.fn();
        render(<DawPluginChip onClick={onClick}>X</DawPluginChip>);
        fireEvent.click(screen.getByText('X'));
        expect(onClick).toHaveBeenCalledTimes(1);
    });
});
