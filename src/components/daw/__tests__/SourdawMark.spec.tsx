import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { SourdawMark } from '../SourdawMark';

describe('SourdawMark', () => {
    it('is one named image that draws the loaf and every piece round it', () => {
        render(<SourdawMark />);

        const mark = screen.getByRole('img', { name: 'Sourdaw logo' });
        const sources = Array.from(mark.querySelectorAll('img'), (image) => image.getAttribute('src'));
        expect(sources).toContain('/logo-parts/loaf.png');
        expect(sources).toContain('/logo-parts/p00.png');
        expect(sources).toHaveLength(34);
    });

    it('does not animate', () => {
        const { container } = render(<SourdawMark />);

        expect(container.querySelector('style')).toBeNull();
        expect(container.innerHTML).not.toContain('animation');
    });
});
