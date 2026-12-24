import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DevicePanelHeaderSlots } from '../DevicePanelHeader';

describe('DevicePanelHeaderSlots without a window', () => {
    it('draws usable controls in place, preset before actions', () => {
        const onPreset = vi.fn();
        const onAction = vi.fn();
        const { container } = render(
            <section>
                <DevicePanelHeaderSlots
                    preset={<button onClick={onPreset}>Preset</button>}
                    actions={<button onClick={onAction}>Delta</button>}
                />
            </section>
        );

        const buttons = screen.getAllByRole('button');
        expect(buttons.map((button) => button.textContent)).toEqual(['Preset', 'Delta']);
        expect(container.querySelector('section')).toContainElement(screen.getByRole('button', { name: 'Delta' }));
        fireEvent.click(screen.getByRole('button', { name: 'Preset' }));
        fireEvent.click(screen.getByRole('button', { name: 'Delta' }));
        expect(onPreset).toHaveBeenCalledOnce();
        expect(onAction).toHaveBeenCalledOnce();
    });

    it('draws tabs in place on a full-width line below the preset and actions', () => {
        render(
            <DevicePanelHeaderSlots
                preset={<button>Preset</button>}
                actions={<button>Delta</button>}
                tabs={<button>Tone</button>}
            />
        );

        const buttons = screen.getAllByRole('button');
        expect(buttons.map((button) => button.textContent)).toEqual(['Preset', 'Delta', 'Tone']);
        expect(screen.getByRole('button', { name: 'Tone' }).parentElement).toHaveClass('min-w-0', 'basis-full');
    });

    it('adds no element in place when there are no tabs', () => {
        const { container } = render(<DevicePanelHeaderSlots actions={<button>Delta</button>} />);

        expect(container.firstElementChild?.children).toHaveLength(1);
    });
});
