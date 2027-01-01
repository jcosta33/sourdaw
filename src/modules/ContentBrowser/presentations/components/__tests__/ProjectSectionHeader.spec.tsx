import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { SectionHeader } from '../ProjectSectionHeader';

describe('ProjectSectionHeader', () => {
    it('starts its label on the edge of the cards below it', () => {
        render(<SectionHeader title="Audio files" />);
        const band = screen.getByText('Audio files').closest('[data-slot="header-band"]');
        expect(band).toHaveClass('px-0');
        expect(band).not.toHaveClass('px-2');
    });
});
