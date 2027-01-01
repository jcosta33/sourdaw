import { type ReactNode } from 'react';

import { render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AnalysisPanel } from '../AnalysisPanel';

vi.mock('#/components/daw/DawPanelSurface', () => ({
    DawPanelSurface: ({ children }: { children: ReactNode }) => <div data-testid="daw-panel-surface">{children}</div>,
}));

vi.mock('#/components/daw/DawAnalysisCard', () => ({
    DawAnalysisRecess: ({ className, children }: { className?: string; children: ReactNode }) => (
        <div data-slot="analysis-recess" className={className}>
            {children}
        </div>
    ),
    DawAnalysisCard: ({
        title,
        recessed = true,
        className,
        children,
    }: {
        title: string;
        recessed?: boolean;
        className?: string;
        children: ReactNode;
    }) => (
        <div
            data-testid={`analysis-card-${title.toLowerCase().replaceAll(/\s+/g, '-')}`}
            data-slot="analysis-card"
            data-recessed={String(recessed)}
            className={className}
        >
            <h3>{title}</h3>
            {children}
        </div>
    ),
}));

vi.mock('#/components/ui/scroll-area', () => ({
    ScrollArea: ({ className, children }: { className?: string; children: ReactNode }) => (
        <div data-testid="scroll-area" className={className}>
            {children}
        </div>
    ),
}));

vi.mock('../LUFSMeter', () => ({
    LUFSMeter: ({ width, height, readout }: { width: number; height: number; readout?: string }) => (
        <div data-testid="lufs-meter" data-readout={readout} style={{ width, height }}>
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

describe('AnalysisPanel', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('should render without crashing', () => {
        render(<AnalysisPanel />);
        expect(screen.getByTestId('daw-panel-surface')).toBeInTheDocument();
    });

    it('should render scroll area filling the dock height', () => {
        render(<AnalysisPanel />);
        expect(screen.getByTestId('scroll-area')).toHaveClass(
            'min-h-0',
            'flex-1',
            '[&_[data-slot=scroll-area-viewport]>div]:h-full'
        );
    });

    it('renders the five analysis columns in order with two stacked recesses in Stereo', () => {
        render(<AnalysisPanel />);
        const headings = screen.getAllByRole('heading').map((heading) => heading.textContent);
        expect(headings).toEqual(['Spectrum', 'Oscilloscope', 'Spectrogram', 'Stereo', 'LUFS']);

        expect(screen.getByTestId('analysis-card-spectrum')).toHaveAttribute('data-recessed', 'true');
        expect(screen.getByTestId('analysis-card-oscilloscope')).toHaveAttribute('data-recessed', 'true');
        expect(screen.getByTestId('analysis-card-spectrogram')).toHaveAttribute('data-recessed', 'true');
        expect(screen.getByTestId('analysis-card-lufs')).toHaveAttribute('data-recessed', 'true');

        const stereoCard = screen.getByTestId('analysis-card-stereo');
        expect(stereoCard).toHaveAttribute('data-recessed', 'false');
        const recesses = stereoCard.querySelectorAll('[data-slot="analysis-recess"]');
        expect(recesses).toHaveLength(2);
        expect(recesses[0]).toHaveClass('flex-1');
        expect(recesses[1]).toHaveClass('h-7', 'shrink-0');
    });

    it('does not render old titles, subtitles, or removed cards', () => {
        render(<AnalysisPanel />);
        for (const removedText of [
            'Spectrum Analyzer',
            'Goniometer',
            'Phase Correlation',
            'Wavetable 3D',
            'Spatial Panner',
            'Level by frequency',
            'Current waveform',
            'Frequency over time',
            'Stereo image',
            'Momentary, short-term, and integrated loudness.',
            'Mono compatibility',
        ]) {
            expect(screen.queryByRole('heading', { name: removedText })).not.toBeInTheDocument();
            expect(screen.queryByText(removedText)).not.toBeInTheDocument();
        }
    });

    it('uses a container-query grid that wraps below 900px and fills one row from 900px with faint dividers', () => {
        render(<AnalysisPanel />);
        const spectrumCard = screen.getByTestId('analysis-card-spectrum');
        const grid = spectrumCard.parentElement;
        const container = grid?.parentElement;

        expect(container).toHaveClass('@container/analysis', 'h-full', 'w-full');
        expect(grid).toHaveClass(
            'grid',
            'min-h-full',
            'w-full',
            'grid-cols-6',
            'auto-rows-[minmax(168px,1fr)]',
            '@[900px]/analysis:h-full',
            '@[900px]/analysis:min-h-[160px]',
            '@[900px]/analysis:grid-cols-[minmax(0,1.25fr)_minmax(0,1.05fr)_minmax(0,1.05fr)_minmax(148px,0.85fr)_minmax(172px,0.95fr)]',
            '@[900px]/analysis:grid-rows-1'
        );

        expect(spectrumCard).toHaveClass('col-span-2', '@[900px]/analysis:col-span-1');
        expect(screen.getByTestId('analysis-card-oscilloscope')).toHaveClass(
            'col-span-2',
            'border-l',
            'border-border-soft',
            '@[900px]/analysis:col-span-1'
        );
        expect(screen.getByTestId('analysis-card-spectrogram')).toHaveClass(
            'col-span-2',
            'border-l',
            'border-border-soft',
            '@[900px]/analysis:col-span-1'
        );
        expect(screen.getByTestId('analysis-card-stereo')).toHaveClass(
            'col-span-3',
            'border-t',
            'border-border-soft',
            '@[900px]/analysis:col-span-1',
            '@[900px]/analysis:border-t-0',
            '@[900px]/analysis:border-l'
        );
        expect(screen.getByTestId('analysis-card-lufs')).toHaveClass(
            'col-span-3',
            'border-t',
            'border-l',
            'border-border-soft',
            '@[900px]/analysis:col-span-1',
            '@[900px]/analysis:border-t-0'
        );
    });

    it('sizes all six measured metering children from their ResizeObserver boxes', () => {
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
            const stereoCard = screen.getByTestId('analysis-card-stereo');
            const recesses = stereoCard.querySelectorAll<HTMLElement>('[data-slot="analysis-recess"]');
            expect(recesses).toHaveLength(2);
            const goniometer = within(stereoCard).getByTestId('goniometer');
            const phaseCorrelation = within(stereoCard).getByTestId('phase-correlation');
            expect(recesses.item(0)).toContainElement(goniometer);
            expect(recesses.item(1)).toContainElement(phaseCorrelation);

            expect(screen.getByTestId('spectrum-analyzer')).toHaveStyle({ width: '100px', height: '80px' });
            expect(screen.getByTestId('oscilloscope')).toHaveStyle({ width: '100px', height: '80px' });
            expect(screen.getByTestId('spectrogram')).toHaveStyle({ width: '100px', height: '80px' });
            expect(goniometer).toHaveStyle({ width: '80px', height: '80px' });
            expect(phaseCorrelation).toHaveStyle({ width: '100px', height: '80px' });
            expect(screen.getByTestId('lufs-meter')).toHaveStyle({ width: '60px', height: '80px' });
            expect(screen.getByTestId('lufs-meter')).toHaveAttribute('data-readout', 'beside');
        } finally {
            globalThis.ResizeObserver = OriginalResizeObserver;
        }
    });
});
