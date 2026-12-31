import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { DawBrowserGroupTitle } from '../DawBrowserGroupTitle';

describe('DawBrowserGroupTitle', () => {
    it.each([
        { tone: 'plain', colour: 'text-[var(--color-browser-row-meta)]' },
        { tone: 'play-dough', colour: 'text-[var(--color-browser-heading-play-dough)]' },
    ] as const)('draws the $tone title in its own colour and in the one title style', ({ tone, colour }) => {
        render(<DawBrowserGroupTitle tone={tone}>Samples</DawBrowserGroupTitle>);

        expect(screen.getByText('Samples')).toHaveClass(colour, 'px-1', 'text-[11px]', 'leading-[1.3]');
    });
});
