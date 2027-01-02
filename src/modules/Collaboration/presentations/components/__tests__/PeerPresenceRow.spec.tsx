import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { PeerPresenceRow } from '../PeerPresenceRow';

describe('PeerPresenceRow', () => {
    it('renders the name, subtitle, peer color variable, and Live status', () => {
        const { container } = render(
            <ul>
                <PeerPresenceRow
                    name="Theo"
                    color="#ef4444"
                    subtitle="Changes everything except branches"
                    wireVariant="live"
                    statusDot="live"
                    statusLabel="Live"
                />
            </ul>
        );
        expect(screen.getByText('Theo')).toBeInTheDocument();
        expect(screen.getByText('Changes everything except branches')).toBeInTheDocument();
        expect(screen.getByText('Live')).toHaveClass('collab-st', 'collab-st-live');
        expect(container.querySelector('li')?.style.getPropertyValue('--peer-color')).toBe('#ef4444');
    });

    it('renders the wait wire class and Away status when a peer drops out', () => {
        const { container } = render(
            <ul>
                <PeerPresenceRow
                    name="Theo"
                    color="#ef4444"
                    subtitle="May reconnect without help"
                    wireVariant="wait"
                    statusDot="work"
                    statusLabel="Away"
                />
            </ul>
        );
        expect(container.querySelector('li')).toHaveClass('collab-wire-wait');
        expect(screen.getByText('Away')).toHaveClass('collab-st-work');
    });

    it('renders the off wire class and Not in step status when diverged', () => {
        const { container } = render(
            <ul>
                <PeerPresenceRow
                    name="Mirela"
                    color="#22c55e"
                    subtitle="Has to leave and join again"
                    wireVariant="off"
                    statusDot="bad"
                    statusLabel="Not in step"
                />
            </ul>
        );
        expect(container.querySelector('li')).toHaveClass('collab-wire-off');
        expect(screen.getByText('Not in step')).toHaveClass('collab-st-bad');
    });

    it('renders the remove button when onRemove is provided and invokes it on click', () => {
        const onRemove = vi.fn();
        render(
            <ul>
                <PeerPresenceRow
                    name="Ada"
                    color="#ef4444"
                    subtitle="Changes everything except branches"
                    wireVariant="live"
                    statusDot="live"
                    statusLabel="Live"
                    onRemove={onRemove}
                />
            </ul>
        );
        fireEvent.click(screen.getByRole('button', { name: 'Remove Ada' }));
        expect(onRemove).toHaveBeenCalledTimes(1);
    });
});
