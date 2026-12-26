import { render } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { DawMeterBar } from '../DawMeterBar';

describe('DawMeterBar', () => {
    it('should set fill width from value', () => {
        const { container } = render(<DawMeterBar value={40} />);
        const fill = container.querySelector('.h-full.rounded-full');
        expect(fill).toHaveStyle({ width: '40%' });
    });

    it('keeps the bar and its fill in forced colours, which override background colours', () => {
        const { container } = render(<DawMeterBar value={40} fillClassName="bg-lit" />);
        const bar = container.firstElementChild;

        expect(bar).toHaveClass('forced-colors:outline-1', 'forced-colors:outline-[CanvasText]');
        expect(bar?.firstElementChild).toHaveClass('forced-colors:bg-[Highlight]', 'bg-lit');
    });
});
