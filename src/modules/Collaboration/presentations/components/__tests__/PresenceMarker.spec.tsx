import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { PresenceMarker } from '../PresenceMarker';

describe('PresenceMarker', () => {
    it('renders the playhead label with "plays here" suffix', () => {
        render(<PresenceMarker name="Cue" color="#f00" left={4} variant="playhead" />);
        expect(screen.getByText('Cue plays here')).toBeInTheDocument();
    });
});

describe('PresenceMarker — variant branching', () => {
    it('renders "{name} plays here" for playhead and "{name}" for cursor', () => {
        const { rerender } = render(<PresenceMarker name="Alice" color="#ff0000" left={10} variant="playhead" />);
        expect(screen.getByText('Alice plays here')).toBeInTheDocument();

        rerender(<PresenceMarker name="Alice" color="#ff0000" left={10} variant="cursor" />);
        expect(screen.getByText('Alice')).toBeInTheDocument();
    });

    it('positions both playhead and cursor labels flush at left', () => {
        const { rerender } = render(<PresenceMarker name="X" color="#f00" left={10} variant="playhead" />);
        expect(screen.getByText('X plays here').style.left).toBe('10px');

        rerender(<PresenceMarker name="X" color="#f00" left={10} variant="cursor" />);
        expect(screen.getByText('X').style.left).toBe('10px');
    });
});

describe('PresenceMarker — track dot conditional rendering', () => {
    it('does not render the track dot for playhead variant even when trackDotY is provided', () => {
        const { container } = render(
            <PresenceMarker name="X" color="#f00" left={10} variant="playhead" trackDotY={50} />
        );
        expect(container.querySelector('.rounded-full')).toBeNull();
    });

    it('does not render the track dot for cursor variant when trackDotY is null', () => {
        const { container } = render(
            <PresenceMarker name="X" color="#f00" left={10} variant="cursor" trackDotY={null} />
        );
        expect(container.querySelector('.rounded-full')).toBeNull();
    });

    it('renders the 8px track dot centered on the 1px line for cursor variant when trackDotY is a number', () => {
        const { container } = render(
            <PresenceMarker name="X" color="#00ff00" left={20} variant="cursor" trackDotY={50} />
        );
        const dot = container.querySelector<HTMLElement>('.rounded-full');
        expect(dot).not.toBeNull();
        expect(dot?.style.left).toBe('16.5px');
        expect(dot?.style.top).toBe('46px');
    });
});
