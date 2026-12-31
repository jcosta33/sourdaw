import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { DawUnlitWindow } from '../DawUnlitWindow';

describe('DawUnlitWindow', () => {
    it('shows its message and hides the empty sheets from assistive technology', () => {
        const { container } = render(
            <DawUnlitWindow titleStrip={<div data-testid="title-strip" />}>
                <p>Waiting</p>
            </DawUnlitWindow>
        );

        expect(screen.getByText('Waiting').closest('[aria-hidden="true"]')).toBeNull();
        expect(screen.getByTestId('title-strip')).toBe(container.firstElementChild?.firstElementChild);
        expect(container.querySelectorAll('[aria-hidden="true"]').length).toBeGreaterThan(0);
    });
});
