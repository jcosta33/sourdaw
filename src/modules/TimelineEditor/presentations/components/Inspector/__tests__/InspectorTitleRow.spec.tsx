import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { InspectorTitleRow } from '../InspectorTitleRow';

const colorStrip = (): Element | null => screen.getByRole('heading').previousElementSibling;

describe('InspectorTitleRow', () => {
    it('heads the view with the title and writes the kind beside it', () => {
        render(<InspectorTitleRow title="Concrete Hall" kind="Bus" />);
        expect(screen.getByRole('heading', { level: 2, name: 'Concrete Hall' })).toBeInTheDocument();
        expect(screen.getByRole('heading').nextElementSibling).toHaveTextContent('Bus');
    });

    it('names the heading by the given name alone and leaves the control inside it its own name', () => {
        render(
            <InspectorTitleRow
                title={
                    <button type="button" aria-label="Rename track: Bass">
                        Bass
                    </button>
                }
                headingName="Bass"
            />
        );
        expect(screen.getByRole('heading', { level: 2, name: 'Bass' })).toBeInTheDocument();
        expect(screen.getByRole('button')).toHaveAccessibleName('Rename track: Bass');
    });

    it('gives a title that is plain text the medium weight a title control has', () => {
        render(<InspectorTitleRow title="Concrete Hall" />);
        expect(screen.getByRole('heading')).toHaveClass('font-medium');
    });

    it('hides the kind in a row too narrow for both', () => {
        render(<InspectorTitleRow title="Concrete Hall" kind="Bus" />);
        const kind = screen.getByText('Bus');
        expect(kind).toHaveClass('@max-[8rem]:hidden');
        expect(kind.parentElement).toHaveClass('@container');
    });

    it('writes nothing beside a title with no kind', () => {
        render(<InspectorTitleRow title="Lead Vocal" />);
        expect(screen.getByRole('heading').nextElementSibling).toBeNull();
    });

    it('hands the track colour to the strip', () => {
        render(<InspectorTitleRow title="Lead Vocal" color="oklch(0.56 0.17 350)" />);
        expect(colorStrip()?.getAttribute('style')).toContain('oklch(from oklch(0.56 0.17 350)');
    });

    it('leaves the strip on its own fallback for a colour it cannot read', () => {
        render(<InspectorTitleRow title="Lead Vocal" color="not-a-colour" />);
        expect(colorStrip()?.getAttribute('style')).toBeNull();
    });
});
