import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { type SetlistItem } from '../../../stores/setlistStore';
import { SetlistNowDisplay } from '../SetlistNowDisplay';

const onlySong: SetlistItem = {
    id: 'only',
    name: 'Opener',
    projectPath: null,
    bpm: null,
    timeSignature: null,
    estimatedDuration: 0,
    notes: '',
    programChange: null,
    color: '#000000',
    autoStop: false,
    gapSeconds: 0,
    markers: [],
};

describe('SetlistNowDisplay', () => {
    it('keeps the end of the set readable on a Next key that cannot be used', () => {
        render(
            <SetlistNowDisplay
                items={[onlySong]}
                currentIndex={0}
                autoAdvance={false}
                endPassed={false}
                blockedByLoop={false}
                nowFocusHandlers={{}}
                keyFocusHandlers={{}}
            />,
            {
                wrapper: TooltipProvider,
            }
        );

        const next = screen.getByRole('button', { name: 'Next, end of the set' });

        expect(next).toHaveAttribute('aria-disabled', 'true');
        expect(within(next).getByText('End of the set')).toHaveClass('text-text-secondary!');
        expect(next).not.toHaveClass('text-text-secondary!');
    });

    it('keeps step keys pinned outside the scrolling Now card and lets the card shrink below 98px', () => {
        const { container } = render(
            <SetlistNowDisplay
                items={[onlySong]}
                currentIndex={0}
                autoAdvance={false}
                endPassed={false}
                blockedByLoop={false}
                nowFocusHandlers={{}}
                keyFocusHandlers={{}}
            />,
            {
                wrapper: TooltipProvider,
            }
        );

        const nowCard = screen.getByTestId('setlist-now');
        const column = nowCard.parentElement;
        const previousButton = screen.getByRole('button', { name: 'Previous song' });
        const nextButton = screen.getByRole('button', { name: 'Next, end of the set' });

        expect(nowCard).toHaveClass('overflow-y-auto', 'min-h-0');
        expect(nowCard).not.toHaveClass('min-h-[98px]');
        expect(column).not.toBeNull();
        expect(column).not.toHaveClass('overflow-y-auto');
        expect(nowCard).not.toContainElement(previousButton);
        expect(nowCard).not.toContainElement(nextButton);

        for (const scrollable of container.querySelectorAll('.overflow-y-auto')) {
            expect(scrollable).not.toContainElement(previousButton);
            expect(scrollable).not.toContainElement(nextButton);
        }
    });
});
