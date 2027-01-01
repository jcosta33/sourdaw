import { type ReactElement, useState } from 'react';

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { RotaryKnob, type RotaryKnobComponent } from '#/components/daw/RotaryKnob';
import { contrastRatio, readThemeToken, THEMES } from '#/styles/testing/themeTokens';

import { LayerStack } from '../LayerStack';

function defaultProps(overrides: Record<string, unknown> = {}) {
    return {
        numLayers: 2,
        activeLayer: 0,
        layerLevel: 1,
        layerPan: 0,
        currentEngine: 0,
        onActiveLayerChange: vi.fn(),
        onNumLayersChange: vi.fn(),
        onLevelChange: vi.fn(),
        onPanChange: vi.fn(),
        ...overrides,
    };
}

const addButton = () => screen.queryByRole('button', { name: 'Add layer' });
const removeButton = () => screen.queryByRole('button', { name: /^Remove layer \d$/u });
const layerKeys = () => screen.getAllByRole('button', { name: /^Layer \d/u });

function press(button: HTMLElement | null): void {
    if (!button) {
        throw new Error('Expected the layer count button');
    }
    button.focus();
    fireEvent.click(button);
}

/** A stack whose count follows its buttons, as the panel's does. */
function CountingStack({ start }: { start: number }): ReactElement {
    const [numLayers, setNumLayers] = useState(start);

    return (
        <>
            <button type="button" onClick={() => setNumLayers(4)}>
                Elsewhere
            </button>
            <LayerStack {...defaultProps({ numLayers, onNumLayersChange: setNumLayers })} />
        </>
    );
}

describe('LayerStack', () => {
    describe('layer count controls', () => {
        it('offers no remove button when only one layer remains', () => {
            render(<LayerStack {...defaultProps({ numLayers: 1 })} />);
            expect(removeButton()).toBeNull();
            expect(addButton()).toHaveTextContent('Add layer');
        });

        it('offers no add button when four layers exist', () => {
            render(<LayerStack {...defaultProps({ numLayers: 4 })} />);
            expect(addButton()).toBeNull();
            expect(removeButton()).toHaveTextContent('Remove layer 4');
        });

        it('offers both buttons when three layers exist', () => {
            render(<LayerStack {...defaultProps({ numLayers: 3 })} />);
            expect(addButton()).toHaveTextContent('Add layer');
            expect(removeButton()).toHaveTextContent('Remove layer 3');
        });

        it('emits the decremented layer count when remove is clicked', () => {
            const onNumLayersChange = vi.fn();
            render(<LayerStack {...defaultProps({ numLayers: 3, onNumLayersChange })} />);
            const minusBtn = screen.getByRole('button', { name: 'Remove layer 3' });
            fireEvent.click(minusBtn);
            expect(onNumLayersChange).toHaveBeenLastCalledWith(2);
        });

        it.each(['Add layer', 'Remove layer 3'])('takes one step for one press of Enter on %s', (name) => {
            render(<LayerStack {...defaultProps({ numLayers: 3 })} />);
            const button = screen.getByRole('button', { name });

            // False means the default, which is what presses the button, was prevented.
            expect(fireEvent.keyDown(button, { key: 'Enter' })).toBe(true);
            expect(fireEvent.keyDown(button, { key: 'Enter', repeat: true })).toBe(false);
        });

        it('emits the incremented layer count when add is clicked', () => {
            const onNumLayersChange = vi.fn();
            render(<LayerStack {...defaultProps({ numLayers: 2, onNumLayersChange })} />);
            const plusBtn = screen.getByRole('button', { name: 'Add layer' });
            fireEvent.click(plusBtn);
            expect(onNumLayersChange).toHaveBeenLastCalledWith(3);
        });

        it.each([
            [2.7, 2, 3, 1],
            [0, 1, 2, null],
            [9, 4, null, 3],
        ])('counts a stored %s as %i layers and steps from that', (stored, inUse, added, removed) => {
            const onNumLayersChange = vi.fn();
            render(<LayerStack {...defaultProps({ numLayers: stored, onNumLayersChange })} />);

            expect(layerKeys()).toHaveLength(inUse);
            const writes = [addButton(), removeButton()].map((button) => {
                if (!button) {
                    return null;
                }
                onNumLayersChange.mockClear();
                fireEvent.click(button);
                return onNumLayersChange.mock.calls[0]?.[0];
            });
            expect(writes).toEqual([added, removed]);
        });
    });

    describe('focus when a button leaves its row', () => {
        it('stays on the add button in the next row, then moves to remove when no row is left', () => {
            render(<CountingStack start={2} />);

            press(addButton());
            expect(addButton()).toHaveFocus();

            press(addButton());
            expect(addButton()).toBeNull();
            expect(removeButton()).toHaveFocus();
        });

        it('stays on the remove button in the row above, then moves to add when no layer can go', () => {
            render(<CountingStack start={3} />);

            press(removeButton());
            expect(removeButton()).toHaveFocus();

            press(removeButton());
            expect(removeButton()).toBeNull();
            expect(addButton()).toHaveFocus();
        });

        it('leaves focus that is elsewhere where it is', () => {
            render(<CountingStack start={2} />);
            addButton()?.focus();
            const elsewhere = screen.getByRole('button', { name: 'Elsewhere' });

            press(elsewhere);

            expect(elsewhere).toHaveFocus();
        });
    });

    describe('layer selection', () => {
        it('exposes the selected layer as pressed', () => {
            render(<LayerStack {...defaultProps({ activeLayer: 1 })} />);
            expect(screen.getByRole('button', { name: /Layer 1/u })).toHaveAttribute('aria-pressed', 'false');
            expect(screen.getByRole('button', { name: /Layer 2/u })).toHaveAttribute('aria-pressed', 'true');
        });

        it('shows four layers and makes a key of each one in use only', () => {
            render(<LayerStack {...defaultProps({ numLayers: 3 })} />);
            expect(layerKeys()).toHaveLength(3);
            expect(screen.getByText('Layer 4')).toHaveTextContent('Layer 4, not in use');
        });

        it.each(THEMES)('keeps the name of a layer not in use at 4.5:1 on the plate in the %s theme', (theme) => {
            render(<LayerStack {...defaultProps({ numLayers: 3 })} />);
            const name = screen.getByText('Layer 4');

            const colors = Array.from(name.classList).filter((value) => value.startsWith('text-text-'));
            expect(colors).toHaveLength(1);
            const ink = readThemeToken(theme, `--color-${colors[0]!.slice('text-'.length)}`);
            for (const plate of ['--surface-plate-top', '--surface-base']) {
                expect(contrastRatio(ink, readThemeToken(theme, plate)), plate).toBeGreaterThanOrEqual(4.5);
            }
            expect(name).toHaveClass('forced-colors:text-[GrayText]');
        });

        it('routes a layer-button click to onActiveLayerChange with the index', () => {
            const onActiveLayerChange = vi.fn();
            render(<LayerStack {...defaultProps({ numLayers: 3, activeLayer: 0, onActiveLayerChange })} />);
            fireEvent.click(screen.getByText('Layer 2'));
            expect(onActiveLayerChange).toHaveBeenLastCalledWith(1);
        });

        it('shows the current engine name only for the active layer', () => {
            // ENGINE_NAMES = ['Wavetable','Analog','FM','String','Granular','Additive','Sampler']
            render(<LayerStack {...defaultProps({ numLayers: 2, activeLayer: 0, currentEngine: 3 })} />);
            expect(screen.getByRole('button', { name: /Layer 1/u })).toHaveTextContent('Layer 1String');
            expect(screen.getByRole('button', { name: /Layer 2/u }).textContent).toBe('Layer 2');
        });

        it('falls back to "Wavetable" when the engine index is out of range', () => {
            render(<LayerStack {...defaultProps({ activeLayer: 0, currentEngine: 99 })} />);
            expect(screen.getByRole('button', { name: /Layer 1/u })).toHaveTextContent('Layer 1Wavetable');
        });
    });

    describe('active layer level + pan knobs', () => {
        it('emits onLevelChange when the Level slider is incremented', () => {
            const onLevelChange = vi.fn();
            render(<LayerStack {...defaultProps({ layerLevel: 0.5, onLevelChange })} />);
            const levelSlider = screen.getAllByRole('slider')[0]!;
            levelSlider.focus();
            fireEvent.keyDown(levelSlider, { key: 'ArrowUp' });
            fireEvent.keyUp(levelSlider, { key: 'ArrowUp' });
            expect(onLevelChange).toHaveBeenCalledWith(0.51, false);
        });

        it('emits onPanChange when the Pan slider is incremented', () => {
            const onPanChange = vi.fn();
            render(<LayerStack {...defaultProps({ layerPan: 0, onPanChange })} />);
            const panSlider = screen.getAllByRole('slider')[1]!;
            panSlider.focus();
            fireEvent.keyDown(panSlider, { key: 'ArrowUp' });
            fireEvent.keyUp(panSlider, { key: 'ArrowUp' });
            expect(onPanChange).toHaveBeenCalledWith(0.01, false);
        });

        it.each([
            [0, 'C', 'Centre'],
            [-0.25, 'L 25%', 'Left 25%'],
            [0.25, 'R 25%', 'Right 25%'],
            [1, 'R 100%', 'Right 100%'],
        ])('prints a pan of %s as %s and says %s', (layerPan, printed, spoken) => {
            render(<LayerStack {...defaultProps({ layerPan })} />);

            expect(screen.getByRole('slider', { name: 'Layer 1 pan' })).toHaveAttribute('aria-valuetext', spoken);
            expect(screen.getByText(printed)).toBeInTheDocument();
        });

        it('groups level and pan under the chosen layer, with the level in percent', () => {
            render(<LayerStack {...defaultProps({ activeLayer: 1, layerLevel: 0.8 })} />);

            const group = screen.getByRole('group', { name: 'Layer 2' });
            expect(group).toContainElement(screen.getByRole('slider', { name: 'Layer 2 level' }));
            expect(group).toContainElement(screen.getByRole('slider', { name: 'Layer 2 pan' }));
            expect(screen.getByRole('slider', { name: 'Layer 2 level' })).toHaveAttribute('aria-valuetext', '80%');
        });

        it('hands both knobs to the knob it is given, under their parameters', () => {
            const drawn = new Map<string | undefined, string | undefined>();
            const Knob: RotaryKnobComponent = (props) => {
                drawn.set(props.paramId, props['aria-label']);
                return <RotaryKnob {...props} />;
            };

            render(<LayerStack {...defaultProps()} rotaryKnob={Knob} />);

            expect([...drawn]).toEqual([
                ['layerLevel', 'Layer 1 level'],
                ['layerPan', 'Layer 1 pan'],
            ]);
        });

        it('stands the picture it is given between the rows and the knobs, and fills the tab', () => {
            const { container } = render(<LayerStack {...defaultProps()} display={<p>Picture</p>} />);

            const picture = screen.getByText('Picture');
            expect(picture.previousElementSibling).toBe(screen.getByRole('group', { name: 'Layers' }));
            expect(picture.nextElementSibling).toBe(screen.getByRole('group', { name: 'Layer 1' }));
            expect(container.firstElementChild).toHaveClass('flex-1', 'flex-col', 'gap-3.5');
        });
    });
});
