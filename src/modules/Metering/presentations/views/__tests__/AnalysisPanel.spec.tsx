import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { AnalysisPanel } from '../AnalysisPanel';

// Mock UI components
vi.mock('#/components/daw/DawPanelSurface', () => ({
    DawPanelSurface: ({ children }: { children: React.ReactNode }) => (
        <div data-testid="daw-panel-surface">{children}</div>
    ),
}));

vi.mock('#/components/daw/DawAnalysisCard', () => ({
    DawAnalysisCard: ({ title, children, size }: { title: string; children: React.ReactNode; size: string }) => (
        <div data-testid={`analysis-card-${title.toLowerCase().replaceAll(/\s+/g, '-')}`} data-size={size}>
            <h3>{title}</h3>
            {children}
        </div>
    ),
}));

vi.mock('#/components/ui/scroll-area', () => ({
    ScrollArea: ({ children }: { children: React.ReactNode }) => <div data-testid="scroll-area">{children}</div>,
}));

// Mock metering components
vi.mock('../LUFSMeter', () => ({
    LUFSMeter: ({ width, height }: { width: number; height: number }) => (
        <div data-testid="lufs-meter" style={{ width, height }}>
            LUFS Meter
        </div>
    ),
}));

vi.mock('../PhaseCorrelationDisplay', () => ({
    PhaseCorrelationDisplay: ({ width, height }: { width: number; height: number }) => (
        <div data-testid="phase-correlation" style={{ width, height }}>
            Phase Correlation
        </div>
    ),
}));

vi.mock('../Oscilloscope', () => ({
    Oscilloscope: ({ width, height }: { width: number; height: number }) => (
        <div data-testid="oscilloscope" style={{ width, height }}>
            Oscilloscope
        </div>
    ),
}));

vi.mock('../SpectrumAnalyzer', () => ({
    SpectrumAnalyzer: ({ width, height }: { width: number; height: number }) => (
        <div data-testid="spectrum-analyzer" style={{ width, height }}>
            Spectrum Analyzer
        </div>
    ),
}));

vi.mock('../Spectrogram', () => ({
    Spectrogram: ({ width, height }: { width: number; height: number }) => (
        <div data-testid="spectrogram" style={{ width, height }}>
            Spectrogram
        </div>
    ),
}));

vi.mock('../Goniometer', () => ({
    Goniometer: ({ size }: { size: number }) => (
        <div data-testid="goniometer" style={{ width: size, height: size }}>
            Goniometer
        </div>
    ),
}));

vi.mock('../SpatialPanner', () => ({
    SpatialPanner: ({ size }: { size: number }) => (
        <div data-testid="spatial-panner" style={{ width: size, height: size }}>
            Spatial Panner
        </div>
    ),
}));

vi.mock('../Wavetable3D', () => ({
    Wavetable3D: ({ width, height }: { width: number; height: number }) => (
        <div data-testid="wavetable-3d" style={{ width, height }}>
            Wavetable 3D
        </div>
    ),
}));

describe('AnalysisPanel', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('should render without crashing', () => {
        render(<AnalysisPanel />);
        expect(screen.getByTestId('daw-panel-surface')).toBeInTheDocument();
    });

    it('should render scroll area', () => {
        render(<AnalysisPanel />);
        expect(screen.getByTestId('scroll-area')).toBeInTheDocument();
    });

    it('should render Spectrum Analyzer card', () => {
        render(<AnalysisPanel />);
        expect(screen.getByTestId('analysis-card-spectrum-analyzer')).toBeInTheDocument();
        expect(screen.getByText('Spectrum Analyzer')).toBeInTheDocument();
    });

    it('should render Oscilloscope card', () => {
        render(<AnalysisPanel />);
        expect(screen.getByTestId('analysis-card-oscilloscope')).toBeInTheDocument();
        expect(screen.getByText('Oscilloscope')).toBeInTheDocument();
    });

    it('should render Spectrogram card', () => {
        render(<AnalysisPanel />);
        expect(screen.getByTestId('analysis-card-spectrogram')).toBeInTheDocument();
        expect(screen.getByText('Spectrogram')).toBeInTheDocument();
    });

    it('should render Wavetable 3D card', () => {
        render(<AnalysisPanel />);
        expect(screen.getByTestId('analysis-card-wavetable-3d')).toBeInTheDocument();
        expect(screen.getByText('Wavetable 3D')).toBeInTheDocument();
    });

    it('should render Goniometer card', () => {
        render(<AnalysisPanel />);
        expect(screen.getByTestId('analysis-card-goniometer')).toBeInTheDocument();
        expect(screen.getByText('Goniometer')).toBeInTheDocument();
    });

    it('should render Spatial Panner card', () => {
        render(<AnalysisPanel />);
        expect(screen.getByTestId('analysis-card-spatial-panner')).toBeInTheDocument();
        expect(screen.getByText('Spatial Panner')).toBeInTheDocument();
    });

    it('should render LUFS card', () => {
        render(<AnalysisPanel />);
        expect(screen.getByTestId('analysis-card-lufs')).toBeInTheDocument();
        expect(screen.getByText('LUFS')).toBeInTheDocument();
    });

    it('should render Phase Correlation card', () => {
        render(<AnalysisPanel />);
        expect(screen.getByTestId('analysis-card-phase-correlation')).toBeInTheDocument();
        expect(screen.getByText('Phase Correlation')).toBeInTheDocument();
    });

    it.each([
        ['spectrum-analyzer', 'wide'],
        ['oscilloscope', 'wide'],
        ['spectrogram', 'wide'],
        ['wavetable-3d', 'wide'],
        ['goniometer', 'square'],
        ['spatial-panner', 'square'],
        ['lufs', 'square'],
        ['phase-correlation', 'full'],
    ])('gives the %s card the %s size on one shared grid', (testId, size) => {
        render(<AnalysisPanel />);
        const card = screen.getByTestId(`analysis-card-${testId}`);
        expect(card).toHaveAttribute('data-size', size);
        expect(card.parentElement).toHaveClass('grid', 'auto-rows-[152px]');
    });

    it('sizes measured metering children from the measured body box', () => {
        const OriginalResizeObserver = globalThis.ResizeObserver;
        class MeasuringResizeObserver {
            private readonly callback: ResizeObserverCallback;
            constructor(callback: ResizeObserverCallback) {
                this.callback = callback;
            }
            observe(target: Element): void {
                this.callback(
                    [
                        {
                            target,
                            contentRect: DOMRectReadOnly.fromRect({ width: 100, height: 80 }),
                        } as ResizeObserverEntry,
                    ],
                    this
                );
            }
            unobserve(): void {}
            disconnect(): void {}
        }
        globalThis.ResizeObserver = MeasuringResizeObserver;
        try {
            render(<AnalysisPanel />);
            expect(screen.getByTestId('phase-correlation')).toHaveStyle({ width: '100px', height: '80px' });
            expect(screen.getByTestId('lufs-meter')).toHaveStyle({ width: '60px', height: '80px' });
        } finally {
            globalThis.ResizeObserver = OriginalResizeObserver;
        }
    });
});
