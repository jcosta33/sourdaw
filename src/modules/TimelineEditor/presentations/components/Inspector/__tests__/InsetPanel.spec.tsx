import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { InsetPanel } from '../InsetPanel';

describe('InsetPanel', () => {
    it('should render children', () => {
        render(<InsetPanel>Inside</InsetPanel>);
        expect(screen.getByText('Inside')).toBeInTheDocument();
    });
});
