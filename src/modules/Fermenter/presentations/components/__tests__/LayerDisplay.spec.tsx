import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_PATCH, type FermenterPatch } from '../../../models/FermenterPatch';
import { LayerDisplay } from '../LayerDisplay';
import { OscillatorDisplay } from '../OscillatorDisplay';

const DEVICE = 'fermenter-layer-display';

function view(overrides: Partial<FermenterPatch> = {}) {
    return <LayerDisplay deviceId={DEVICE} patch={{ ...DEFAULT_PATCH, ...overrides }} />;
}

function well(container: HTMLElement): HTMLElement {
    const display = container.querySelector<HTMLElement>('[data-oscillator-display]');
    if (!display) {
        throw new Error('no display');
    }
    return display;
}

describe('LayerDisplay', () => {
    it('shows the Oscillator tab’s picture with nothing to press', () => {
        const { container } = render(view({ unisonVoices: 6, unisonDetune: 40 }));
        const display = within(well(container));

        expect(display.getByRole('img', { name: /./u })).toBeInTheDocument();
        expect(display.getByText('6 voices, 40 ct')).toBeInTheDocument();
        expect(screen.queryByRole('button')).not.toBeInTheDocument();
        expect(screen.queryByRole('group')).not.toBeInTheDocument();
        expect(container.querySelector('[tabindex]')).toBeNull();
    });

    it('follows the chosen layer and the engine', () => {
        const { container, rerender } = render(view({ numLayers: 2, activeLayer: 0, oscEngine: 0 }));
        expect(within(well(container)).getByText('Layer 1')).toBeInTheDocument();
        expect(within(well(container)).getByText('Wavetable')).toBeInTheDocument();

        rerender(view({ numLayers: 2, activeLayer: 1, oscEngine: 2 }));

        expect(within(well(container)).getByText('Layer 2')).toBeInTheDocument();
        expect(within(well(container)).getByText('FM')).toBeInTheDocument();
        expect(screen.queryByText('not in use')).not.toBeInTheDocument();
    });

    it.each([
        [1, 1],
        [2.7, 2],
    ])('says in its header that a chosen layer is not in use: %f layers, layer index %i', (numLayers, activeLayer) => {
        const { container } = render(view({ numLayers, activeLayer }));

        expect(within(well(container)).getByText('not in use')).toBeInTheDocument();
    });

    it.each([
        ['one layer, chosen', 1, 0, 0],
        ['two layers', 2, 0, 1],
        ['a chosen layer that does not play', 1, 2, 1],
    ])('says the settings may differ from the layers: %s', (_case, numLayers, activeLayer, lines) => {
        render(view({ numLayers, activeLayer }));

        expect(screen.queryAllByText('Patch settings may differ from individual layers')).toHaveLength(lines);
    });

    it('says it as whole words above the picture, with no key to open', () => {
        const { container } = render(view({ numLayers: 2 }));
        const sentence = screen.getByText('Patch settings may differ from individual layers');

        expect(sentence).toHaveClass('text-[11px]', 'text-text-tertiary');
        expect(sentence).not.toHaveClass('truncate');
        expect(sentence).not.toHaveClass('whitespace-nowrap');
        expect(sentence.nextElementSibling).toBe(well(container));
        expect(screen.queryByRole('button')).not.toBeInTheDocument();
    });

    it.each([0, 2])('gives up height down to 120px for engine %i', (oscEngine) => {
        const { container } = render(view({ oscEngine }));

        expect(well(container)).toHaveClass('flex-1', 'shrink-0', 'min-h-[120px]');
        expect(well(container)).not.toHaveClass('min-h-[150px]');
    });

    it('leaves the Oscillator tab’s display its wave keys and its own lowest height', () => {
        const { container } = render(<OscillatorDisplay deviceId={DEVICE} patch={DEFAULT_PATCH} onParam={vi.fn()} />);

        expect(well(container)).toHaveClass('min-h-[150px]');
        expect(screen.getByRole('group', { name: 'Oscillator waveform' })).toBeInTheDocument();
        expect(screen.queryByText('not in use')).not.toBeInTheDocument();
    });
});
