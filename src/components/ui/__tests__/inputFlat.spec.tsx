import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { Input } from '../input';

describe('the flat Input', () => {
    function renderFlat(): HTMLElement {
        render(<Input variant="flat" aria-label="Name" />);
        return screen.getByRole('textbox', { name: 'Name' });
    }

    it('lies flat with an inset resting line in place of the recess and a border', () => {
        const field = renderFlat();

        expect(field).toHaveClass('bg-transparent', 'inset-ring-1', 'inset-ring-(--color-edge-sheet)');
        expect(field).not.toHaveClass('daw-recess');
        expect(field.className).not.toMatch(/(^| )border(-\d)?( |$)/);
    });

    it('keeps the size, focus ring and invalid ring of the default field', () => {
        expect(renderFlat()).toHaveClass(
            'h-8',
            'px-[13px]',
            'py-[5px]',
            'text-sm',
            'focus-visible:ring-1',
            'focus-visible:ring-ring',
            'aria-invalid:ring-1',
            'aria-invalid:ring-destructive/70'
        );
    });

    it('has an edge in forced colours', () => {
        expect(renderFlat()).toHaveClass(...FORCED_EDGE_CLASS_NAME.split(' '));
    });
});
