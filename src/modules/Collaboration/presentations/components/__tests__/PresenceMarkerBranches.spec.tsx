import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { PresenceMarker } from '../PresenceMarker';

describe('PresenceMarker — label rendering', () => {
    it('renders "{name} plays here" for playhead variant', () => {
        render(<PresenceMarker name="Alice" color="#ff0000" left={10} variant="playhead" />);
        expect(screen.getByText('Alice plays here')).toBeInTheDocument();
    });

    it('renders "{name}" for cursor variant', () => {
        render(<PresenceMarker name="Bob" color="#00ff00" left={20} variant="cursor" />);
        expect(screen.getByText('Bob')).toBeInTheDocument();
    });
});

describe('PresenceMarker — line rendering by variant', () => {
    it('sets dashed 180deg background at full opacity for playhead', () => {
        const { container } = render(<PresenceMarker name="A" color="#f00" left={10} variant="playhead" />);
        const line = container.firstElementChild as HTMLElement;
        expect(line.style.backgroundImage).toContain('repeating-linear-gradient');
        expect(line.style.opacity).toBe('');
    });

    it('sets solid backgroundColor at full opacity for cursor', () => {
        const { container } = render(<PresenceMarker name="A" color="#0f0" left={10} variant="cursor" />);
        const line = container.firstElementChild as HTMLElement;
        expect(line.style.backgroundColor).toBe('rgb(0, 255, 0)');
        expect(line.style.backgroundImage).toBe('');
        expect(line.style.opacity).toBe('');
    });
});

describe('PresenceMarker — label positioning by variant', () => {
    it('playhead label edge is bottom-0 with top-right radius', () => {
        render(<PresenceMarker name="A" color="#f00" left={10} variant="playhead" />);
        expect(screen.getByText('A plays here')).toHaveClass('bottom-0', 'rounded-tr-[3px]');
    });

    it('cursor label edge is top-0 with bottom-right radius', () => {
        render(<PresenceMarker name="A" color="#0f0" left={10} variant="cursor" />);
        expect(screen.getByText('A')).toHaveClass('top-0', 'rounded-br-[3px]');
    });
});

describe('PresenceMarker — track dot', () => {
    it('renders a track dot at (left - 3.5, trackDotY - 4) for cursor with trackDotY', () => {
        const marker = <PresenceMarker name="A" color="#0f0" left={10} variant="cursor" trackDotY={50} />;
        const { container } = render(marker);
        const dot = container.querySelector<HTMLElement>('.rounded-full');
        expect(dot).not.toBeNull();
        expect(dot?.style.left).toBe('6.5px');
        expect(dot?.style.top).toBe('46px');
    });

    it('does not render a track dot for playhead', () => {
        const { container } = render(
            <PresenceMarker name="A" color="#0f0" left={10} variant="playhead" trackDotY={50} />
        );
        expect(container.querySelector('.rounded-full')).toBeNull();
    });

    it('does not render a track dot for cursor without trackDotY', () => {
        const { container } = render(
            <PresenceMarker name="A" color="#0f0" left={10} variant="cursor" trackDotY={null} />
        );
        expect(container.querySelector('.rounded-full')).toBeNull();
    });
});
