import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { StatusAnnouncement } from '../StatusAnnouncement';

describe('StatusAnnouncement', () => {
    it('puts a new node in its live region for the same words said again, and none for a re-render', () => {
        const view = (count: number) => <StatusAnnouncement announcement={{ text: 'Verse moved', count }} />;
        const { rerender } = render(view(1));
        const first = screen.getByText('Verse moved');

        rerender(view(1));
        expect(screen.getByText('Verse moved')).toBe(first);
        rerender(view(2));

        expect(screen.getByText('Verse moved')).not.toBe(first);
        expect(screen.getByRole('status')).toContainElement(screen.getByText('Verse moved'));
    });
});
