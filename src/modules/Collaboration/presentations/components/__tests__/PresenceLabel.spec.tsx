import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { PresenceLabel } from '../PresenceLabel';

describe('PresenceLabel', () => {
    it('renders the label at the given flush left position', () => {
        render(<PresenceLabel name="Bob" color="#444" edge="top" left={10} />);
        const label = screen.getByText('Bob');
        expect(label).toBeInTheDocument();
        expect(label.style.left).toBe('10px');
    });
});
