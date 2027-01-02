import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { usePresence } from '../../hooks/usePresence';
import { PresenceOverlay } from '../PresenceOverlay';

vi.mock('../../hooks/usePresence', () => ({
    usePresence: vi.fn(),
}));

const defaultProps = {
    beatToX: (beat: number) => beat * 10,
    trackIdToCenterY: (_id: string) => 140,
};

describe('PresenceOverlay', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('should render without crashing when no peers are present', () => {
        vi.mocked(usePresence).mockReturnValue([]);
        const { container } = render(<PresenceOverlay {...defaultProps} />);
        expect(container.firstChild).toBeTruthy();
    });

    it('renders both playhead and cursor markers when a peer has both', () => {
        vi.mocked(usePresence).mockReturnValue([
            {
                peerId: 'peer-1',
                name: 'Alice',
                color: '#ff0000',
                playheadBeat: 10,
                cursorBeat: 20,
                cursorTrackId: 'track-1',
            },
        ]);
        render(<PresenceOverlay {...defaultProps} />);
        expect(screen.getByText('Alice plays here')).toBeInTheDocument();
        expect(screen.getByText('Alice')).toBeInTheDocument();
    });

    it('renders only cursor marker when playhead beat is null', () => {
        vi.mocked(usePresence).mockReturnValue([
            {
                peerId: 'peer-2',
                name: 'Bob',
                color: '#00ff00',
                playheadBeat: null,
                cursorBeat: 40,
                cursorTrackId: null,
            },
        ]);
        render(<PresenceOverlay {...defaultProps} />);
        expect(screen.getByText('Bob')).toBeInTheDocument();
        expect(screen.queryByText('Bob plays here')).toBeNull();
    });

    it('renders only playhead marker when cursor beat is null', () => {
        vi.mocked(usePresence).mockReturnValue([
            {
                peerId: 'peer-3',
                name: 'Carol',
                color: '#0000ff',
                playheadBeat: 5,
                cursorBeat: null,
                cursorTrackId: null,
            },
        ]);
        render(<PresenceOverlay {...defaultProps} />);
        expect(screen.getByText('Carol plays here')).toBeInTheDocument();
        expect(screen.queryByText('Carol')).toBeNull();
    });

    it('renders no markers for a peer with both playhead and cursor null', () => {
        vi.mocked(usePresence).mockReturnValue([
            {
                peerId: 'peer-4',
                name: 'Dave',
                color: '#ffffff',
                playheadBeat: null,
                cursorBeat: null,
                cursorTrackId: null,
            },
        ]);
        render(<PresenceOverlay {...defaultProps} />);
        expect(screen.queryByText('Dave')).toBeNull();
        expect(screen.queryByText('Dave plays here')).toBeNull();
    });

    it('positions cursor flush at beatToX(cursorBeat)', () => {
        vi.mocked(usePresence).mockReturnValue([
            {
                peerId: 'peer-5',
                name: 'Eve',
                color: '#ff00ff',
                playheadBeat: null,
                cursorBeat: 15,
                cursorTrackId: 'track-1',
            },
        ]);
        render(<PresenceOverlay {...defaultProps} />);
        const label = screen.getByText('Eve');
        expect(label.style.left).toBe('150px');
    });

    it('places the focus dot at the visible row center and hides it when the row is absent', () => {
        vi.mocked(usePresence).mockReturnValue([
            {
                peerId: 'peer-1',
                name: 'Alice',
                color: '#ff0000',
                playheadBeat: null,
                cursorBeat: 15,
                cursorTrackId: 'short-track',
            },
        ]);
        const { container, rerender } = render(
            <PresenceOverlay {...defaultProps} trackIdToCenterY={(id) => (id === 'short-track' ? 53 : null)} />
        );
        expect(container.querySelector('.rounded-full')).toHaveStyle({ top: '49px' });

        rerender(<PresenceOverlay {...defaultProps} trackIdToCenterY={() => null} />);

        expect(container.querySelector('.rounded-full')).toBeNull();
    });
});
