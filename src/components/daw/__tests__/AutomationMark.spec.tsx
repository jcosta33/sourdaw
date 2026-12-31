import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { AutomationMark } from '../AutomationMark';

describe('AutomationMark', () => {
    it('draws one line in the text colour at the size and width it is given, hidden from a screen reader', () => {
        render(<AutomationMark className="size-2" strokeWidth={2.4} data-testid="mark" />);

        const mark = screen.getByTestId('mark');
        expect(mark).toHaveClass('size-2');
        expect(mark).toHaveAttribute('stroke', 'currentColor');
        expect(mark).toHaveAttribute('stroke-width', '2.4');
        expect(mark).toHaveAttribute('aria-hidden', 'true');
        expect(mark.querySelectorAll('path')).toHaveLength(1);
    });
});
