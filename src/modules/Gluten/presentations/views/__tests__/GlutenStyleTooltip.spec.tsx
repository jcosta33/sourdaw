import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { GlutenPanel } from '../GlutenPanel';

// The shared setup stubs the tooltip out; these cases observe the real one.
vi.unmock('#/components/ui/tooltip');

describe('a Gluten style key', () => {
    it.each([
        ['Glue', 'Hold it together'],
        ['Punch', 'Grab the front'],
        ['Smooth', 'Let it settle'],
        ['Pump', 'Lean into it'],
    ])('says what %s is for when the keyboard reaches it', async (name, purpose) => {
        render(<GlutenPanel deviceId="gluten-style-tooltip" />, { wrapper: TooltipProvider });
        const styles = within(screen.getByRole('group', { name: 'Compressor style' }));
        expect(screen.queryByRole('tooltip')).toBeNull();

        fireEvent.focus(styles.getByRole('button', { name }));

        expect(await screen.findByRole('tooltip')).toHaveTextContent(purpose);
    });
});
