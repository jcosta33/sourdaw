import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { expectLatchKey } from '#/helpers/__tests__/expectLatchKey';

import { DEFAULT_BAND } from '../../../models/BacteriaPatch';
import { BandStrip } from '../BandStrip';

describe('BandStrip', () => {
    it('should render', () => {
        render(<BandStrip index={0} band={DEFAULT_BAND} isActive onSelect={vi.fn()} onParamChange={vi.fn()} />);
        expect(screen.getByText(/band 1/i)).toBeInTheDocument();
        fireEvent.click(screen.getByText('S'));
    });

    it('labels its gain slider with the band number for an accessible name', () => {
        // BandStrip renders its visible label as a sibling span; the gain knob
        // must still carry an accessible name (not fall back to the generic
        // "Parameter control"), and that name must distinguish per-band knobs.
        const { rerender } = render(
            <BandStrip index={0} band={DEFAULT_BAND} isActive onSelect={vi.fn()} onParamChange={vi.fn()} />
        );
        expect(screen.getByRole('slider', { name: 'Band 1 gain' })).toBeInTheDocument();

        rerender(<BandStrip index={2} band={DEFAULT_BAND} isActive onSelect={vi.fn()} onParamChange={vi.fn()} />);
        expect(screen.getByRole('slider', { name: 'Band 3 gain' })).toBeInTheDocument();
    });

    it('provides distinct 24 pixel mute and solo targets with legible labels', () => {
        const { rerender } = render(
            <BandStrip index={0} band={DEFAULT_BAND} isActive onSelect={vi.fn()} onParamChange={vi.fn()} />
        );

        const solo = screen.getByRole('button', { name: 'Solo band 1', pressed: false });
        const mute = screen.getByRole('button', { name: 'Mute band 1', pressed: false });
        expect(solo).toHaveClass('size-6', 'text-[11px]');
        expect(mute).toHaveClass('size-6', 'text-[11px]');
        expectLatchKey(solo, { light: 'solo', on: false });
        expectLatchKey(mute, { light: 'mute', on: false });
        expect(solo.parentElement).toHaveClass('gap-0.5');
        expect(solo.closest('.min-w-\\[104px\\]')).not.toBeNull();

        rerender(
            <BandStrip
                index={0}
                band={{ ...DEFAULT_BAND, solo: true, mute: true }}
                isActive
                onSelect={vi.fn()}
                onParamChange={vi.fn()}
            />
        );
        expectLatchKey(screen.getByRole('button', { name: 'Solo band 1', pressed: true }), { light: 'solo', on: true });
        expectLatchKey(screen.getByRole('button', { name: 'Mute band 1', pressed: true }), { light: 'mute', on: true });
    });
});
