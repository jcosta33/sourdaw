import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { CollaborationStatusRow } from '../CollaborationStatusRow';

describe('CollaborationStatusRow', () => {
    it('renders the status title and live region attributes', () => {
        render(<CollaborationStatusRow dot="live" title="Live, 2 people" subtitle={null} />);
        const status = screen.getByRole('status');
        expect(status).toHaveAttribute('aria-live', 'polite');
        expect(status).toHaveTextContent('Live, 2 people');
        expect(status).toHaveClass('collab-st', 'collab-st-live');
    });

    it.each([
        ['live', 'collab-st-live'],
        ['open', 'collab-st-open'],
        ['work', 'collab-st-work'],
        ['bad', 'collab-st-bad'],
        ['none', 'collab-st-none'],
    ] as const)('applies %s dot class %s', (dot, expectedClass) => {
        render(<CollaborationStatusRow dot={dot} title="Status" subtitle={null} />);
        expect(screen.getByRole('status')).toHaveClass(expectedClass);
    });

    it('renders the optional subtitle indented under the status dot', () => {
        render(<CollaborationStatusRow dot="none" title="Just you here" subtitle="Not connected to anyone" />);
        const subtitle = screen.getByText('Not connected to anyone');
        expect(subtitle).toBeInTheDocument();
        expect(subtitle).toHaveClass('pl-[15px]');
    });
});
