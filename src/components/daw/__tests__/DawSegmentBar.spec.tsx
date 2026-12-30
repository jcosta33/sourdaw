import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { DawSegmentBar } from '../DawSegmentBar';

describe('DawSegmentBar', () => {
    it('is hidden from assistive technology and claims no progress value', () => {
        render(<DawSegmentBar />);

        const bar = screen.getByTestId('segment-bar');
        expect(bar).toHaveAttribute('aria-hidden', 'true');
        expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    });
});
