import { screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { renderWithOpenRows as render } from '../../../../__tests__/foldRows';
import { MasterVisualizationsSection } from '../MasterVisualizationsSection';

const lifecycle = vi.hoisted(() => ({
    phaseCleanup: vi.fn(),
    goniometerCleanup: vi.fn(),
}));

// Mock external dependencies
vi.mock('#/components/daw/DawDisplaySurface', () => ({
    DawDisplaySurface: ({
        children,
        accentTop,
        className,
    }: {
        children: React.ReactNode;
        accentTop?: boolean;
        className?: string;
    }) => (
        <div data-testid="display-surface" data-accent-top={accentTop} className={className}>
            {children}
        </div>
    ),
}));

vi.mock('#/components/daw/DawHeaderBand', () => ({
    DawHeaderBand: ({ title, compact, actions }: { title?: string; compact?: boolean; actions?: React.ReactNode }) => (
        <div data-testid="header-band" data-compact={compact}>
            {title}
            {actions}
        </div>
    ),
}));

vi.mock('#/modules/Metering/presentations/views', async () => {
    const { useEffect } = await vi.importActual<typeof import('react')>('react');

    return {
        LUFSMeter: () => <div data-testid="lufs-meter">LUFS Meter</div>,
        PhaseCorrelationDisplay: () => {
            useEffect(
                () => () => {
                    lifecycle.phaseCleanup();
                },
                []
            );
            return <div data-testid="phase-correlation">Phase Correlation</div>;
        },
        Oscilloscope: () => <div data-testid="oscilloscope">Oscilloscope</div>,
        SpectrumAnalyzer: () => <div data-testid="spectrum-analyzer">Spectrum Analyzer</div>,
        Spectrogram: () => <div data-testid="spectrogram">Spectrogram</div>,
        Goniometer: () => {
            useEffect(
                () => () => {
                    lifecycle.goniometerCleanup();
                },
                []
            );
            return <div data-testid="goniometer">Goniometer</div>;
        },
    };
});

const renderWithTooltip = (ui: React.ReactElement) => {
    return render(<TooltipProvider>{ui}</TooltipProvider>);
};

const ALL_ANALYZER_TEST_IDS = [
    'lufs-meter',
    'goniometer',
    'oscilloscope',
    'spectrum-analyzer',
    'spectrogram',
    'phase-correlation',
];

describe('MasterVisualizationsSection', () => {
    it('should render without crashing', () => {
        renderWithTooltip(<MasterVisualizationsSection />);
        expect(screen.getByRole('button', { name: 'Analysis & Metering' })).toBeInTheDocument();
    });

    it('should render header band with title', () => {
        renderWithTooltip(<MasterVisualizationsSection />);
        const headerBand = screen.getByTestId('header-band');
        expect(headerBand).toHaveAttribute('data-compact', 'true');
        expect(headerBand).toHaveTextContent('Analysis & Metering');
    });

    it('mounts only the LUFS meter by default', () => {
        // Audit m18: mounting all six analyzers together means six
        // continuous requestAnimationFrame loops running for the entire time
        // the master track's Inspector is open, whether or not anyone is
        // looking at six of them. Only the default selection should mount.
        renderWithTooltip(<MasterVisualizationsSection />);

        expect(screen.getByTestId('lufs-meter')).toBeInTheDocument();
        for (const testId of ALL_ANALYZER_TEST_IDS.filter((id) => id !== 'lufs-meter')) {
            expect(screen.queryByTestId(testId)).not.toBeInTheDocument();
        }
    });

    it('mounts exactly one display surface at a time', () => {
        renderWithTooltip(<MasterVisualizationsSection />);
        expect(screen.getAllByTestId('display-surface')).toHaveLength(1);
    });

    it('switches the primary analyzer while the secondary remains Off', () => {
        renderWithTooltip(<MasterVisualizationsSection />);

        fireEvent.change(screen.getByLabelText('Primary analyzer'), { target: { value: 'spectrogram' } });

        expect(screen.getByTestId('spectrogram')).toBeInTheDocument();
        expect(screen.queryByTestId('lufs-meter')).not.toBeInTheDocument();
        expect(screen.getAllByTestId('display-surface')).toHaveLength(1);
        for (const testId of ALL_ANALYZER_TEST_IDS.filter((id) => id !== 'spectrogram')) {
            expect(screen.queryByTestId(testId)).not.toBeInTheDocument();
        }
    });

    it('offers every analyzer as a scope option', () => {
        renderWithTooltip(<MasterVisualizationsSection />);
        const select = screen.getByLabelText<HTMLSelectElement>('Primary analyzer');
        expect([...select.options].map((option) => option.value)).toEqual([
            'lufs',
            'goniometer',
            'oscilloscope',
            'spectrum',
            'spectrogram',
            'phase',
        ]);
        expect(screen.queryByTestId('spatial-panner')).not.toBeInTheDocument();
        expect(select.querySelector('option[value="panner"]')).toBeNull();
        expect(screen.queryByTestId('wavetable-3d')).not.toBeInTheDocument();
        expect(select.querySelector('option[value="wavetable3d"]')).toBeNull();
    });

    it('offers a second analyzer slot that starts Off and excludes the primary choice', () => {
        renderWithTooltip(<MasterVisualizationsSection />);

        const secondary = screen.getByLabelText<HTMLSelectElement>('Secondary analyzer');
        expect(secondary.value).toBe('off');
        expect([...secondary.options].map((option) => option.value)).toEqual([
            'off',
            'goniometer',
            'oscilloscope',
            'spectrum',
            'spectrogram',
            'phase',
        ]);
        expect(secondary.querySelector('option[value="panner"]')).toBeNull();
        expect(secondary.querySelector('option[value="wavetable3d"]')).toBeNull();
    });

    it.each([
        ['phase', 'phase-correlation'],
        ['goniometer', 'goniometer'],
    ])('mounts LUFS with the unique secondary analyzer %s', (analyzer, testId) => {
        renderWithTooltip(<MasterVisualizationsSection />);

        fireEvent.change(screen.getByLabelText('Secondary analyzer'), { target: { value: analyzer } });

        expect(screen.getByTestId('lufs-meter')).toBeInTheDocument();
        expect(screen.getByTestId(testId)).toBeInTheDocument();
        expect(screen.getAllByTestId('display-surface')).toHaveLength(2);
        expect(screen.getAllByTestId('lufs-meter')).toHaveLength(1);
        expect(screen.getAllByTestId(testId)).toHaveLength(1);
    });

    it('fills every analyzer recess with the screen colour when two analyzers are mounted', () => {
        renderWithTooltip(<MasterVisualizationsSection />);
        fireEvent.change(screen.getByLabelText('Secondary analyzer'), { target: { value: 'phase' } });

        const recesses = screen.getAllByTestId('display-surface');
        expect(recesses).toHaveLength(2);
        for (const recess of recesses) {
            expect(recess).toHaveClass('bg-[var(--color-screen)]');
        }
    });

    it('clears the secondary selection when the primary changes to the same analyzer', () => {
        renderWithTooltip(<MasterVisualizationsSection />);
        fireEvent.change(screen.getByLabelText('Secondary analyzer'), { target: { value: 'phase' } });

        const primary = screen.getByLabelText<HTMLSelectElement>('Primary analyzer');
        expect([...primary.options].map((option) => option.value)).toContain('phase');
        fireEvent.change(primary, { target: { value: 'phase' } });

        expect(screen.getByLabelText('Secondary analyzer')).toHaveValue('off');
        expect(screen.getByTestId('phase-correlation')).toBeInTheDocument();
        expect(screen.queryByTestId('lufs-meter')).not.toBeInTheDocument();
        expect(screen.getAllByTestId('display-surface')).toHaveLength(1);
    });

    it('unmounts secondary analyzers and runs their effect cleanup when switched Off or changed', () => {
        lifecycle.phaseCleanup.mockClear();
        lifecycle.goniometerCleanup.mockClear();
        renderWithTooltip(<MasterVisualizationsSection />);

        fireEvent.change(screen.getByLabelText('Secondary analyzer'), { target: { value: 'phase' } });
        expect(screen.getByTestId('phase-correlation')).toBeInTheDocument();
        fireEvent.change(screen.getByLabelText('Secondary analyzer'), { target: { value: 'goniometer' } });
        expect(screen.queryByTestId('phase-correlation')).not.toBeInTheDocument();
        expect(lifecycle.phaseCleanup).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId('goniometer')).toBeInTheDocument();

        fireEvent.change(screen.getByLabelText('Secondary analyzer'), { target: { value: 'off' } });
        expect(screen.queryByTestId('goniometer')).not.toBeInTheDocument();
        expect(lifecycle.goniometerCleanup).toHaveBeenCalledTimes(1);
        expect(screen.getAllByTestId('display-surface')).toHaveLength(1);
    });

    it('unmounts both analyzer children and cleans up their effects when the section leaves', () => {
        lifecycle.phaseCleanup.mockClear();
        lifecycle.goniometerCleanup.mockClear();
        const { unmount } = renderWithTooltip(<MasterVisualizationsSection />);
        fireEvent.change(screen.getByLabelText('Secondary analyzer'), { target: { value: 'phase' } });
        fireEvent.change(screen.getByLabelText('Primary analyzer'), { target: { value: 'goniometer' } });

        unmount();

        expect(lifecycle.phaseCleanup).toHaveBeenCalledTimes(1);
        expect(lifecycle.goniometerCleanup).toHaveBeenCalledTimes(1);
    });
});
