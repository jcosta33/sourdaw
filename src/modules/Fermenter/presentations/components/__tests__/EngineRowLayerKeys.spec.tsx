/**
 * The row's chosen keys, and a layer key while the layer count changes under it, as an undo or a collaborator
 * can change it.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { ENGINE_NAMES } from '../../../models/FermenterPatch';
import { EngineRow } from '../EngineRow';

// The suite's tooltip stub renders another tree than the app's; focus is kept or lost by the real one.
vi.unmock('#/components/ui/tooltip');

function row(numLayers: number, onLayerChange: (layer: number) => void) {
    return (
        <EngineRow
            activeLayer={0}
            numLayers={numLayers}
            engine={0}
            onLayerChange={onLayerChange}
            onEngineChange={vi.fn()}
        />
    );
}

function renderRow(numLayers: number) {
    const onLayerChange = vi.fn<(layer: number) => void>();
    const view = render(row(numLayers, onLayerChange), { wrapper: TooltipProvider });
    return { onLayerChange, setLayerCount: (count: number) => view.rerender(row(count, onLayerChange)) };
}

function secondKey(): HTMLElement {
    return within(screen.getByRole('group', { name: 'Layer' })).getByRole('button', { name: 'Layer 2' });
}

/**
 * A click, then the key events of Enter and Space. jsdom turns neither key into a click, so the keys only show
 * that the key has no handler of its own for them; the browser spec presses them for real.
 */
function press(key: HTMLElement): void {
    fireEvent.click(key);
    for (const name of ['Enter', ' ']) {
        fireEvent.keyDown(key, { key: name });
        fireEvent.keyUp(key, { key: name });
    }
}

describe('the chosen keys', () => {
    function pressed(group: string): (string | null)[] {
        const keys = within(screen.getByRole('group', { name: group })).getAllByRole('button', { pressed: true });
        return keys.map((key) => key.textContent);
    }

    function renderChosen(activeLayer: number, engine: number) {
        render(
            <EngineRow
                activeLayer={activeLayer}
                numLayers={4}
                engine={engine}
                onLayerChange={vi.fn()}
                onEngineChange={vi.fn()}
            />,
            { wrapper: TooltipProvider }
        );
    }

    it.each([0, 1, 2, 3])('are exactly one layer for a chosen layer of %s', (layer) => {
        renderChosen(layer, 0);

        expect(pressed('Layer')).toEqual([String(layer + 1)]);
    });

    it.each(ENGINE_NAMES.map((name, engine) => [name, engine] as const))(
        'are exactly the %s engine when it is chosen',
        (name, engine) => {
            renderChosen(0, engine);

            expect(pressed('Oscillator engine')).toEqual([name]);
        }
    );
});

// jsdom knows no pointer, so these read the classes the key is left with once its looks are merged. The panel's
// segment has no held look, and no state of a layer key may bring one.
describe('a layer key under the pointer', () => {
    function looks(activeLayer: number) {
        render(
            <EngineRow
                activeLayer={activeLayer}
                numLayers={1}
                engine={0}
                onLayerChange={vi.fn()}
                onEngineChange={vi.fn()}
            />,
            { wrapper: TooltipProvider }
        );
        const classes = [...secondKey().classList];
        return {
            cursors: classes.filter((name) => name.startsWith('cursor-')),
            fills: classes.filter((name) => name.startsWith('bg-')),
            // Wherever `hover:` stands, so that a hover fill behind a further variant counts too.
            hoverFills: classes.filter((name) => name.includes('hover:bg-')),
            held: classes.filter((name) => name.includes('active:')),
        };
    }

    it('shows the normal cursor and no hover fill while its layer is not in use', () => {
        expect(looks(0)).toEqual({
            cursors: ['cursor-default'],
            fills: [],
            hoverFills: ['hover:bg-transparent'],
            held: [],
        });
    });

    it('keeps the chosen fill, under the pointer too, when it is chosen but not in use', () => {
        expect(looks(1)).toEqual({
            cursors: ['cursor-default'],
            fills: ['bg-choice-fill'],
            hoverFills: [],
            held: [],
        });
    });

    it('keeps the hand cursor and the hover fill while its layer is in use', () => {
        render(
            <EngineRow activeLayer={0} numLayers={2} engine={0} onLayerChange={vi.fn()} onEngineChange={vi.fn()} />,
            { wrapper: TooltipProvider }
        );

        expect(secondKey()).toHaveClass('cursor-pointer', 'hover:bg-choice-fill-hover');
        expect(secondKey()).not.toHaveClass('cursor-default', 'hover:bg-transparent');
    });
});

describe('a focused layer key when the layer count changes', () => {
    it('keeps the focus when its layer comes into use, and then chooses it', () => {
        const { onLayerChange, setLayerCount } = renderRow(1);
        const key = secondKey();
        act(() => key.focus());

        setLayerCount(2);

        expect(secondKey()).toBe(key);
        expect(key).toHaveFocus();
        expect(key).not.toHaveAttribute('aria-disabled');
        expect(key).not.toHaveAccessibleDescription();
        fireEvent.click(key);
        expect(onLayerChange).toHaveBeenCalledExactlyOnceWith(1);
    });

    it('keeps the focus when its layer goes out of use, and then writes nothing', () => {
        const { onLayerChange, setLayerCount } = renderRow(2);
        const key = secondKey();
        act(() => key.focus());

        setLayerCount(1);

        expect(secondKey()).toBe(key);
        expect(key).toHaveFocus();
        expect(key).toHaveAttribute('aria-disabled', 'true');
        expect(key).toHaveAccessibleDescription('Layer 2 is not in use. Add it on the Layers tab.');
        press(key);
        expect(onLayerChange).not.toHaveBeenCalled();
    });
});
