import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { SectionHeader } from '../ProjectSectionHeader';

describe('ProjectSectionHeader', () => {
    it('keeps its side padding in the Project browser', () => {
        render(<SectionHeader title="Audio files" />);
        expect(screen.getByText('Audio files').closest('[data-slot="header-band"]')).toHaveClass('px-2');
    });
});
