import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { AutomationLaneHeader } from '../AutomationLaneHeader';

vi.mock('#/components/daw/DawMicroBadge', () => ({
    DawMicroBadge: ({ children, className }: { children: React.ReactNode; className?: string }) => (
        <span className={className}>{children}</span>
    ),
}));

describe('AutomationLaneHeader', () => {
    const defaultProps = {
        parameterName: 'Volume',
        parameterId: 'volume',
        curveColor: '#ff0000',
        currentValue: 0.75,
        isDrawMode: false,
        isYZoomed: false,
        viewMin: 0,
        viewMax: 100,
    };

    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('should render without crashing', () => {
        render(<AutomationLaneHeader {...defaultProps} />);
        expect(screen.getByText('Volume')).toBeInTheDocument();
    });

    it('should display parameter name', () => {
        render(<AutomationLaneHeader {...defaultProps} />);
        expect(screen.getByText('Volume')).toBeInTheDocument();
    });

    it('should display current value when provided', () => {
        render(<AutomationLaneHeader {...defaultProps} currentValue={0.75} />);
        expect(screen.getByText('75%')).toBeInTheDocument();
    });

    it('should not display current value badge when currentValue is null', () => {
        render(<AutomationLaneHeader {...defaultProps} currentValue={null} />);
        expect(screen.queryByText('75%')).not.toBeInTheDocument();
    });

    it('should show DRAW badge when in draw mode', () => {
        render(<AutomationLaneHeader {...defaultProps} isDrawMode={true} />);
        expect(screen.getByText('DRAW')).toBeInTheDocument();
    });

    it('should not show DRAW badge when not in draw mode', () => {
        render(<AutomationLaneHeader {...defaultProps} isDrawMode={false} />);
        expect(screen.queryByText('DRAW')).not.toBeInTheDocument();
    });

    it('never shows a VT badge now the flag is removed', () => {
        render(<AutomationLaneHeader {...defaultProps} />);
        expect(screen.queryByText('VT')).not.toBeInTheDocument();
    });

    it('should show Y-zoom badge when Y-zoomed', () => {
        render(<AutomationLaneHeader {...defaultProps} isYZoomed={true} viewMin={0.2} viewMax={0.8} />);
        expect(screen.getByText('Y:20–80%')).toBeInTheDocument();
    });

    it('should display the current value in the parameter unit', () => {
        render(
            <AutomationLaneHeader
                {...defaultProps}
                parameterId="device-filter:filter-cutoff"
                parameterUnit="Hz"
                currentValue={7442.13}
            />
        );
        expect(screen.getByText('7.4 kHz')).toBeInTheDocument();
    });

    it('should display the Y-zoom range in the parameter unit', () => {
        render(
            <AutomationLaneHeader
                {...defaultProps}
                parameterId="device-filter:filter-cutoff"
                parameterUnit="Hz"
                isYZoomed={true}
                viewMin={20}
                viewMax={20000}
            />
        );
        expect(screen.getByText('Y:20 Hz–20.0 kHz')).toBeInTheDocument();
    });

    it('should display a unitless gain Y-zoom range in dB', () => {
        render(
            <AutomationLaneHeader
                {...defaultProps}
                parameterId="gain"
                currentValue={1}
                isYZoomed={true}
                viewMin={0.5}
                viewMax={2}
            />
        );
        expect(screen.getByText('Y:-6.0 dB–6.0 dB')).toBeInTheDocument();
    });

    it('should display a unitless pan Y-zoom range in L/R', () => {
        render(
            <AutomationLaneHeader
                {...defaultProps}
                parameterId="pan"
                currentValue={0}
                isYZoomed={true}
                viewMin={-1}
                viewMax={1}
            />
        );
        expect(screen.getByText('Y:100L–100R')).toBeInTheDocument();
    });

    it('should not show Y-zoom badge when not Y-zoomed', () => {
        render(<AutomationLaneHeader {...defaultProps} isYZoomed={false} />);
        expect(screen.queryByText(/Y:/)).not.toBeInTheDocument();
    });

    it('should render color indicator', () => {
        const { container } = render(<AutomationLaneHeader {...defaultProps} curveColor="#ff0000" />);
        const colorIndicator =
            container.querySelector('[style*="background-color: rgb(255, 0, 0)"]') ||
            container.querySelector('[style*="#ff0000"]');
        expect(colorIndicator).toBeTruthy();
    });

    it('should omit the collapse button when onCollapse is not provided', () => {
        render(<AutomationLaneHeader {...defaultProps} />);
        expect(screen.queryByRole('button', { name: /collapse/i })).not.toBeInTheDocument();
    });

    it('should render a collapse button and call onCollapse when clicked', () => {
        const onCollapse = vi.fn();
        render(
            <TooltipProvider>
                <AutomationLaneHeader {...defaultProps} onCollapse={onCollapse} />
            </TooltipProvider>
        );

        const collapseButton = screen.getByRole('button', { name: 'Collapse Volume lane' });
        expect(collapseButton).toHaveAttribute('aria-expanded', 'true');

        fireEvent.click(collapseButton);
        expect(onCollapse).toHaveBeenCalledTimes(1);
    });
});
