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

    it('puts a count at the right edge, as far in as the row counts, in the same title style', () => {
        render(
            <DawBrowserGroupTitle tone="plain" count={14}>
                Samples
            </DawBrowserGroupTitle>
        );

        const title = screen.getByText('Samples').parentElement;

        expect(title).toHaveClass('flex', 'justify-between', 'pr-2.5', 'px-1', 'text-[11px]');
        expect(title?.lastElementChild).toHaveTextContent('14');
        expect(title?.lastElementChild).toHaveClass('tabular-nums');
    });
});
