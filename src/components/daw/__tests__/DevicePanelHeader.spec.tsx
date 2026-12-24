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
});
