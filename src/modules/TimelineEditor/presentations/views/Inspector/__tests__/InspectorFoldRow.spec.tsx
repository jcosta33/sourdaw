import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { InspectorFoldRow } from '../InspectorFoldRow';

const row = (needsAttention = false) => (
    <InspectorFoldRow name="Clips" value="2" needsAttention={needsAttention}>
        <p>Row content</p>
    </InspectorFoldRow>
);

const header = () => screen.getByRole('button', { name: 'Clips 2' });

describe('InspectorFoldRow', () => {
    it('starts closed and names its header by the row and its state', () => {
        render(row());

        expect(header()).toHaveAttribute('aria-expanded', 'false');
        expect(screen.queryByText('Row content')).not.toBeInTheDocument();
    });

    it('shows its content inside the element the header controls', () => {
        render(row());
        fireEvent.click(header());

        const content = document.getElementById(header().getAttribute('aria-controls') ?? '');
        expect(header()).toHaveAttribute('aria-expanded', 'true');
        expect(content).toContainElement(screen.getByText('Row content'));
    });

    it('opens by itself when its content comes to need attention, and can be closed again', () => {
        const { rerender } = render(row());

        rerender(row(true));
        expect(header()).toHaveAttribute('aria-expanded', 'true');

        fireEvent.click(header());
        rerender(row(true));
        expect(header()).toHaveAttribute('aria-expanded', 'false');
    });

    it.each(['Delete', 'Backspace'])('keeps %s on its header from the app', (key) => {
        const appKeyDown = vi.fn();
        render(<div onKeyDown={appKeyDown}>{row()}</div>);

        const notPrevented = fireEvent.keyDown(header(), { key });

        expect(notPrevented).toBe(false);
        expect(appKeyDown).not.toHaveBeenCalled();
    });
});
