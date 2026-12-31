import { type ReactElement } from 'react';

import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_PATCH, type BacteriaPatch } from '../../../models/BacteriaPatch';
import { bacteriaStore, DEFAULT_BACTERIA_STATE } from '../../../stores/bacteriaStore';
import { BacteriaPanel } from '../BacteriaPanel';

const layout = vi.hoisted(() => ({ width: 1168 }));
const chooseBacteriaValueWithAudio = vi.fn();

vi.mock('../../components/FitRendererWidth', () => ({
    FitRendererWidth: ({ children }: { children: (width: number) => ReactElement }) => children(layout.width),
}));
vi.mock('../../../useCases/bacteriaParamBridge/chooseBacteriaValueWithAudio', () => ({
    chooseBacteriaValueWithAudio: (...args: unknown[]) => chooseBacteriaValueWithAudio(...args),
}));

const renderPanel = (patch: Partial<BacteriaPatch>) => {
    bacteriaStore.set({ 'dev-1': { ...DEFAULT_BACTERIA_STATE, patch: { ...DEFAULT_PATCH, ...patch } } });
    render(<BacteriaPanel deviceId="dev-1" />);
};

const strips = () => screen.queryAllByRole('group', { name: /^Band \d level$/ });

describe('Bacteria band strips', () => {
    beforeEach(() => {
        layout.width = 1168;
        chooseBacteriaValueWithAudio.mockClear();
    });

    it('stands a strip for every band beside the path in a wide window, with no band choice of its own', () => {
        renderPanel({ bandCount: 4 });

        expect(strips()).toHaveLength(4);
        expect(screen.queryByRole('group', { name: 'Band' })).not.toBeInTheDocument();
    });

    it('shows the chosen band’s strip alone in a narrow window, and chooses another by name', () => {
        layout.width = 320;
        renderPanel({ bandCount: 3 });

        fireEvent.click(within(screen.getByRole('group', { name: 'Band' })).getByRole('button', { name: 'Band 3' }));

        expect(strips()).toHaveLength(1);
        expect(screen.getByRole('slider', { name: 'Band 3 gain' })).toBeInTheDocument();
    });

    it.each([
        { bandCount: 4, width: 320, columns: '25% - ' },
        { bandCount: 4, width: 220, columns: '50% - ' },
        { bandCount: 5, width: 220, columns: '33.3333% - ' },
        { bandCount: 6, width: 220, columns: '33.3333% - ' },
    ])('lines up $bandCount band keys in even columns at $width px', ({ bandCount, width, columns }) => {
        layout.width = width;
        renderPanel({ bandCount });

        const keys = screen.getByRole('group', { name: 'Band' });

        expect(keys.style.gridTemplateColumns).toContain(columns);
    });

    it('says why Mid/side leaves a key or a gain without effect, and still writes a press', () => {
        renderPanel({ bandCount: 3, globalRouting: 'mid-side' });
        const solo = screen.getByRole('button', { name: 'Solo band 1' });

        expect(solo).toHaveAccessibleDescription('No effect in Mid/side');
        expect(screen.getByRole('button', { name: 'Mute band 1' })).not.toHaveAttribute('aria-describedby');
        expect(screen.getByRole('button', { name: 'Mute band 3' })).toHaveAccessibleDescription(
            'Mid/side uses bands 1 and 2'
        );
        expect(screen.getByRole('slider', { name: 'Band 3 gain' })).toHaveAccessibleDescription(
            'Mid/side uses bands 1 and 2'
        );

        fireEvent.click(solo);

        expect(chooseBacteriaValueWithAudio).toHaveBeenCalledExactlyOnceWith('dev-1', {
            bandIndex: 0,
            key: 'solo',
            value: true,
        });
    });
});
