import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import {
    BUILTIN_PIANO_MODELS,
    type GrandBouleMorphState,
    createDefaultMorphState,
} from '../../../models/GrandBouleMorphState';
import { MorphPanel } from '../MorphPanel';

function morph(overrides: Partial<GrandBouleMorphState> = {}): GrandBouleMorphState {
    return { ...createDefaultMorphState(), ...overrides };
}

function defaultProps(overrides: Partial<Parameters<typeof MorphPanel>[0]> = {}) {
    return {
        morph: morph(),
        onMorphPositionChange: vi.fn(),
        onLayerBalanceChange: vi.fn(),
        onModelAChange: vi.fn(),
        onModelBChange: vi.fn(),
        onEnabledChange: vi.fn(),
        ...overrides,
    };
}

describe('MorphPanel — enable toggle', () => {
    it('renders OFF when morph is disabled', () => {
        render(<MorphPanel {...defaultProps({ morph: morph({ enabled: false }) })} />);
        const toggle = screen.getByRole('button', { name: 'Enable morph' });
        expect(toggle).toHaveAccessibleName('Enable morph');
        expect(toggle).toHaveTextContent('OFF');
        expect(toggle).toHaveAttribute('aria-pressed', 'false');
    });

    it('renders ON when morph is enabled', () => {
        render(<MorphPanel {...defaultProps({ morph: morph({ enabled: true }) })} />);
        const toggle = screen.getByRole('button', { name: 'Enable morph' });
        expect(toggle).toHaveTextContent('ON');
        expect(toggle).toHaveAttribute('aria-pressed', 'true');
    });

    it('calls onEnabledChange when the toggle is clicked', () => {
        const onEnabledChange = vi.fn();
        render(<MorphPanel {...defaultProps({ morph: morph({ enabled: false }), onEnabledChange })} />);
        fireEvent.click(screen.getByRole('button', { name: 'Enable morph' }));
        expect(onEnabledChange).toHaveBeenCalledWith(true);
    });
});

describe('MorphPanel — balance readout formatting', () => {
    it('shows "center" when balance is near zero', () => {
        render(<MorphPanel {...defaultProps({ morph: morph({ layerBalance: 0 }) })} />);
        expect(screen.getByText('center')).toBeInTheDocument();
    });

    it('shows "A <n>%" when balance leans toward A (negative)', () => {
        render(<MorphPanel {...defaultProps({ morph: morph({ layerBalance: -0.6 }) })} />);
        expect(screen.getByText('A 60%')).toBeInTheDocument();
    });

    it('shows "B <n>%" when balance leans toward B (positive)', () => {
        render(<MorphPanel {...defaultProps({ morph: morph({ layerBalance: 0.4 }) })} />);
        expect(screen.getByText('B 40%')).toBeInTheDocument();
    });
});

describe('MorphPanel — morph position readout', () => {
    it('shows the morph position as a percentage', () => {
        render(<MorphPanel {...defaultProps({ morph: morph({ morphPosition: 0.75 }) })} />);
        expect(screen.getByText('75%')).toBeInTheDocument();
    });
});

describe('MorphPanel — product voicings', () => {
    it('identifies each model slot and sends each factory choice to its own slot', () => {
        const props = defaultProps();
        render(<MorphPanel {...props} />);

        const modelA = within(screen.getByRole('group', { name: 'Model A' }));
        const modelB = within(screen.getByRole('group', { name: 'Model B' }));
        expect(modelA.getByRole('button', { pressed: true })).toHaveAccessibleName(
            BUILTIN_PIANO_MODELS.find((model) => model.id === props.morph.modelA)?.name
        );
        expect(modelB.getByRole('button', { pressed: true })).toHaveAccessibleName(
            BUILTIN_PIANO_MODELS.find((model) => model.id === props.morph.modelB)?.name
        );
        for (const { id, name } of BUILTIN_PIANO_MODELS) {
            fireEvent.click(modelA.getByRole('button', { name }));
            fireEvent.click(modelB.getByRole('button', { name }));
            expect(props.onModelAChange).toHaveBeenLastCalledWith(id);
            expect(props.onModelBChange).toHaveBeenLastCalledWith(id);
        }
    });

    it('does not offer removed branded aliases', () => {
        render(<MorphPanel {...defaultProps()} />);

        expect(screen.queryByText(/steinway|yamaha/i)).not.toBeInTheDocument();
        expect(screen.queryByText(/Steinway|Yamaha/u)).not.toBeInTheDocument();
    });
});

describe('MorphPanel — knob accessible names', () => {
    it('exposes the morph and balance knobs as named sliders', () => {
        render(<MorphPanel {...defaultProps({ morph: morph({ enabled: true }) })} />);
        expect(screen.getByRole('slider', { name: 'Morph' })).toBeInTheDocument();
        expect(screen.getByRole('slider', { name: 'Balance' })).toBeInTheDocument();
    });
});

describe('MorphPanel — chosen model', () => {
    it('keeps a forced-colours foot on the chosen models only', () => {
        render(<MorphPanel {...defaultProps()} />);
        const models = screen.getAllByRole('button').filter((button) => button.hasAttribute('aria-pressed'));
        const modelButtons = models.filter((button) => button.getAttribute('aria-label') !== 'Enable morph');
        for (const button of modelButtons) {
            expect(button.classList.contains('daw-forced-on')).toBe(button.getAttribute('aria-pressed') === 'true');
        }
        expect(modelButtons.some((button) => button.classList.contains('daw-forced-on'))).toBe(true);
    });
});

describe('MorphPanel — disabled state', () => {
    it('dims the knob area when morph is disabled', () => {
        const { container } = render(<MorphPanel {...defaultProps({ morph: morph({ enabled: false }) })} />);
        const dimmed = container.querySelector('.pointer-events-none.opacity-35');
        expect(dimmed).not.toBeNull();
    });

    it('does not dim the knob area when morph is enabled', () => {
        const { container } = render(<MorphPanel {...defaultProps({ morph: morph({ enabled: true }) })} />);
        const dimmed = container.querySelector('.pointer-events-none.opacity-35');
        expect(dimmed).toBeNull();
    });
});
