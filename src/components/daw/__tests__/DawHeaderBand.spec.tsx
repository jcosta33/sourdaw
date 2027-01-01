import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { DawHeaderBand } from '../DawHeaderBand';

describe('DawHeaderBand', () => {
    it('should render children only when no title actions or startSlot', () => {
        render(
            <DawHeaderBand data-testid="band">
                <span>only</span>
            </DawHeaderBand>
        );
        expect(screen.getByTestId('band')).toHaveTextContent('only');
    });

    it('should render title actions and startSlot in row layout', () => {
        render(
            <DawHeaderBand
                title="Mixer"
                startSlot={<span data-testid="st">icon</span>}
                actions={<button type="button">+</button>}
            />
        );
        expect(screen.getByText('Mixer')).toBeInTheDocument();
        expect(screen.getByTestId('st')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: '+' })).toBeInTheDocument();
    });

    it('draws a strong title in the name tone and leaves a muted title muted', () => {
        const { rerender } = render(<DawHeaderBand tone="strong" title="Mixer" />);

        expect(screen.getByText('Mixer')).toHaveClass('text-text-name');
        expect(screen.getByText('Mixer')).not.toHaveClass('text-foreground');

        rerender(<DawHeaderBand title="Mixer" />);

        expect(screen.getByText('Mixer')).toHaveClass('text-muted-foreground');
        expect(screen.getByText('Mixer')).not.toHaveClass('text-text-name');
    });

    it('should draw the dark bottom line by default for a bar across its panel', () => {
        render(<DawHeaderBand data-testid="band" title="Mixer" />);
        expect(screen.getByTestId('band')).toHaveClass('border-b', 'border-shadow-edge');
        expect(screen.getByTestId('band')).not.toHaveClass('mb-2');
    });

    it('should draw no line and keep 8px below a heading placed inside a panel', () => {
        render(<DawHeaderBand data-testid="band" placement="inPanel" title="Track Role" />);
        expect(screen.getByTestId('band')).not.toHaveClass('border-b');
        expect(screen.getByTestId('band')).not.toHaveClass('border-shadow-edge');
        expect(screen.getByTestId('band')).toHaveClass('mb-2');
    });

    it.each([true, false])('gives a heading inside a panel no side padding (compact: %s)', (compact) => {
        render(<DawHeaderBand data-testid="band" placement="inPanel" compact={compact} title="Track Role" />);
        expect(screen.getByTestId('band')).toHaveClass('px-0');
        expect(screen.getByTestId('band')).not.toHaveClass('px-2');
        expect(screen.getByTestId('band')).not.toHaveClass('px-3');
    });

    it('keeps the side padding of a bar across its panel', () => {
        render(<DawHeaderBand data-testid="band" compact title="Mixer" />);
        expect(screen.getByTestId('band')).toHaveClass('px-2');
    });

    it('pulls the key of a heading inside a panel out by its inset', () => {
        render(<DawHeaderBand placement="inPanel" title="Devices" actions={<button type="button">+</button>} />);
        expect(screen.getByRole('button', { name: '+' }).parentElement).toHaveClass('-mr-[6.5px]');
    });

    it('leaves the key of a bar where the bar puts it', () => {
        render(<DawHeaderBand data-testid="band" title="Mixer" actions={<button type="button">+</button>} />);
        expect(screen.getByRole('button', { name: '+' }).parentElement).toBe(screen.getByTestId('band'));
    });
});
