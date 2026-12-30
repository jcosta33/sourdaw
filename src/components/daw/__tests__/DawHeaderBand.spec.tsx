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
});
