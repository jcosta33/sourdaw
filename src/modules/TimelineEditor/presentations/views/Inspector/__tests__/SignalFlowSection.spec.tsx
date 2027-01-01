import { useState } from 'react';

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { createTrack } from '#/modules/Arrangement/useCases';

import { SignalFlowSection } from '../SignalFlowSection';

const track = createTrack({ id: 't', name: 'Lead', kind: 'audio' });

// Mock external dependencies
vi.mock('../../../components/Inspector/SurfaceCard', () => ({
    SurfaceCard: ({ children }: { children: React.ReactNode }) => <div data-testid="surface-card">{children}</div>,
}));

vi.mock('#/modules/Routing/presentations/views', () => ({
    RoutingGraph: () => <div data-testid="routing-graph">Routing Graph</div>,
}));

const StatefulSignalFlow = ({ initial = false }: { initial?: boolean }) => {
    const [expanded, setExpanded] = useState(initial);
    return <SignalFlowSection track={track} expanded={expanded} onExpandedChange={setExpanded} />;
};

describe('SignalFlowSection', () => {
    it('should render without crashing', () => {
        render(<StatefulSignalFlow />);
        expect(screen.getByText('Signal Flow')).toBeInTheDocument();
    });

    it('says at the row edge where the signal goes', () => {
        render(<StatefulSignalFlow />);
        expect(screen.getByRole('button', { name: 'Signal Flow to Master' })).toBeInTheDocument();
    });

    it('starts the header on the left edge rather than centring it', () => {
        render(<StatefulSignalFlow />);
        expect(screen.getByRole('button', { name: /^Signal Flow/ })).toHaveClass('justify-start');
    });

    it('keeps its chevron in a box of one width in both states', () => {
        render(<StatefulSignalFlow />);
        const button = screen.getByRole('button', { name: /^Signal Flow/ });
        expect(button.firstElementChild).toHaveClass('w-2.5');
        fireEvent.click(button);
        expect(button.firstElementChild).toHaveClass('w-2.5');
    });

    it('should render collapsed by default', () => {
        render(<StatefulSignalFlow />);
        expect(screen.queryByTestId('routing-graph')).not.toBeInTheDocument();
    });

    it('should expand when header is clicked', () => {
        render(<StatefulSignalFlow />);
        const button = screen.getByRole('button');
        fireEvent.click(button);
        expect(screen.getByTestId('routing-graph')).toBeInTheDocument();
    });

    it('should collapse when header is clicked again', () => {
        render(<StatefulSignalFlow />);
        const button = screen.getByRole('button');
        fireEvent.click(button);
        expect(screen.getByTestId('routing-graph')).toBeInTheDocument();
        fireEvent.click(button);
        expect(screen.queryByTestId('routing-graph')).not.toBeInTheDocument();
    });

    it('should toggle aria-expanded attribute', () => {
        render(<StatefulSignalFlow />);
        const button = screen.getByRole('button');
        expect(button).toHaveAttribute('aria-expanded', 'false');
        fireEvent.click(button);
        expect(button).toHaveAttribute('aria-expanded', 'true');
    });

    it('reports the toggled value to its owner and renders from the expanded prop', () => {
        const onExpandedChange = vi.fn();
        const { rerender } = render(
            <SignalFlowSection track={track} expanded={false} onExpandedChange={onExpandedChange} />
        );
        fireEvent.click(screen.getByRole('button'));
        expect(onExpandedChange).toHaveBeenCalledWith(true);
        expect(screen.queryByTestId('routing-graph')).not.toBeInTheDocument();
        rerender(<SignalFlowSection track={track} expanded onExpandedChange={onExpandedChange} />);
        expect(screen.getByTestId('routing-graph')).toBeInTheDocument();
    });

    it('should render surface card when expanded', () => {
        render(<StatefulSignalFlow />);
        const button = screen.getByRole('button');
        fireEvent.click(button);
        expect(screen.getByTestId('surface-card')).toBeInTheDocument();
    });
});
