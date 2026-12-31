import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { flushSync } from 'react-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { handleAiDenoiseClip } from '#/modules/AiGeneration/useCases';
import { notifyAiChange } from '#/modules/AiRuntime/useCases';
import {
    audioToMidi,
    detectDominantPitch,
    insertPolyphonicMidiNotes,
    polyphonicAudioToMidi,
    summarizeFeatures,
} from '#/modules/AudioAnalysis/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { ClipAudioAiSection } from '../ClipAudioAiSection';

vi.mock('#/components/daw/DawHeaderBand', () => ({
    DawHeaderBand: ({
        title,
        startSlot,
        compact,
        className,
    }: {
        title: string;
        startSlot?: React.ReactNode;
        compact?: boolean;
        className?: string;
    }) => (
        <div className={className} data-compact={compact}>
            {startSlot}
            <span>{title}</span>
        </div>
    ),
}));

vi.mock('#/components/ui/button', () => ({
    Button: ({
        children,
        onClick,
        disabled,
        variant,
        size,
        className,
        'aria-label': ariaLabel,
        'aria-pressed': ariaPressed,
    }: {
        children: React.ReactNode;
        onClick?: () => void;
        disabled?: boolean;
        variant?: string;
        size?: string;
        className?: string;
        'aria-label'?: string;
        'aria-pressed'?: boolean;
    }) => (
        <button
            type="button"
            onClick={onClick}
            disabled={disabled}
            data-variant={variant}
            data-size={size}
            className={className}
            aria-label={ariaLabel}
            aria-pressed={ariaPressed}
        >
            {children}
        </button>
    ),
}));

vi.mock('#/components/ui/slider', () => ({
    Slider: ({
        value,
        onValueChange,
        min,
        max,
        step,
        className,
        'aria-label': ariaLabel,
    }: {
        value: number[];
        onValueChange: (v: number[]) => void;
        min: number;
        max: number;
        step: number;
        className?: string;
        'aria-label'?: string;
    }) => (
        <input
            type="range"
            value={value[0]}
            min={min}
            max={max}
            step={step}
            className={className}
            aria-label={ariaLabel}
            onChange={(event) => onValueChange([Number(event.target.value)])}
        />
    ),
}));

vi.mock('#/components/ui/tooltip', () => ({
    Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    TooltipContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    TooltipTrigger: ({ children, asChild: _asChild }: { children: React.ReactNode; asChild?: boolean }) => (
        <>{children}</>
    ),
}));

vi.mock('../../../components/Inspector/ControlHeader', () => ({
    ControlHeader: ({
        label,
        value,
        valueClassName,
        className,
    }: {
        label: string;
        value?: string;
        valueClassName?: string;
        className?: string;
    }) => (
        <div className={className}>
            <span>{label}</span>
            {value && <span className={valueClassName}>{value}</span>}
        </div>
    ),
}));

// Non-spread listing of handleAiDenoiseClip — ClipAudioAiSection imports it for Apply Denoise.
vi.mock('#/modules/AiGeneration/useCases', () => ({
    handleAiDenoiseClip: vi.fn(),
}));

// Non-spread listing of notifyAiChange — ClipAudioAiSection imports it for denoise, MIDI (Basic), and polyphonic success toasts.
vi.mock('#/modules/AiRuntime/useCases', () => ({ notifyAiChange: vi.fn() }));

// Non-spread listing of executeUserAppAction — ClipAudioAiSection imports it for A/B denoise switching.
vi.mock('#/modules/Command/useCases', () => ({ executeUserAppAction: vi.fn(() => Promise.resolve()) }));

// Non-spread listing of audioToMidi, detectDominantPitch, insertPolyphonicMidiNotes, polyphonicAudioToMidi, and summarizeFeatures — ClipAudioAiSection imports each for MIDI (Basic), Analyze Clip, and Audio → MIDI (Poly).
vi.mock('#/modules/AudioAnalysis/useCases', () => ({
    audioToMidi: vi.fn(),
    detectDominantPitch: vi.fn(),
    insertPolyphonicMidiNotes: vi.fn(),
    polyphonicAudioToMidi: vi.fn(),
    summarizeFeatures: vi.fn(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

describe('ClipAudioAiSection', () => {
    const defaultProps = {
        clip: {
            id: 'clip-1',
            type: 'audio' as const,
            name: 'Test Audio',
            trackId: 'track-1',
            startBeat: 0,
            endBeat: 8,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '#ff0000',
            locked: false,
            muted: false,
            audioBufferId: 'buffer-1',
        },
        trackId: 'track-1',
    };

    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('should render without crashing', () => {
        render(<ClipAudioAiSection {...defaultProps} />);
        expect(screen.getByText('AI Actions')).toBeInTheDocument();
    });

    it('should display denoise section', () => {
        render(<ClipAudioAiSection {...defaultProps} />);
        expect(screen.getByText('Denoise')).toBeInTheDocument();
    });

    it('should render denoise strength slider', () => {
        render(<ClipAudioAiSection {...defaultProps} />);
        expect(screen.getByLabelText('Denoise strength')).toBeInTheDocument();
    });

    it('should render apply denoise button', () => {
        render(<ClipAudioAiSection {...defaultProps} />);
        expect(screen.getByRole('button', { name: /Apply Denoise/ })).toBeInTheDocument();
    });

    it('should render original and denoised controls when the clip carries a valid denoise A/B pair', () => {
        const denoisedClip = {
            ...defaultProps.clip,
            audioBufferId: 'buffer-1-denoised-abc',
            originalAudioBufferId: 'buffer-1',
            denoisedAudioBufferId: 'buffer-1-denoised-abc',
        };

        render(<ClipAudioAiSection clip={denoisedClip} trackId="track-1" />);

        expect(screen.getByRole('button', { name: 'Listen to original audio' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Listen to denoised audio' })).toBeInTheDocument();
    });

    it('derives A/B aria-pressed state from clip.audioBufferId and dispatches setClipDenoiseAudio on toggle', () => {
        const denoisedClip = {
            ...defaultProps.clip,
            audioBufferId: 'buffer-1-denoised-abc',
            originalAudioBufferId: 'buffer-1',
            denoisedAudioBufferId: 'buffer-1-denoised-abc',
        };
        const { rerender } = render(<ClipAudioAiSection clip={denoisedClip} trackId="track-1" />);
        const original = screen.getByRole('button', { name: 'Listen to original audio' });
        const denoised = screen.getByRole('button', { name: 'Listen to denoised audio' });
        expect(original).toHaveAttribute('aria-pressed', 'false');
        expect(denoised).toHaveAttribute('aria-pressed', 'true');

        fireEvent.click(original);
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'setClipDenoiseAudio',
            payload: {
                clipId: 'clip-1',
                audioBufferId: 'buffer-1',
                originalAudioBufferId: 'buffer-1',
                denoisedAudioBufferId: 'buffer-1-denoised-abc',
                expectedAudioBufferId: 'buffer-1-denoised-abc',
                expectedOriginalAudioBufferId: 'buffer-1',
                expectedDenoisedAudioBufferId: 'buffer-1-denoised-abc',
            },
        });

        rerender(<ClipAudioAiSection clip={{ ...denoisedClip, audioBufferId: 'buffer-1' }} trackId="track-1" />);
        expect(screen.getByRole('button', { name: 'Listen to original audio' })).toHaveAttribute(
            'aria-pressed',
            'true'
        );
        expect(screen.getByRole('button', { name: 'Listen to denoised audio' })).toHaveAttribute(
            'aria-pressed',
            'false'
        );

        fireEvent.click(screen.getByRole('button', { name: 'Listen to denoised audio' }));
        expect(executeUserAppAction).toHaveBeenLastCalledWith({
            type: 'setClipDenoiseAudio',
            payload: {
                clipId: 'clip-1',
                audioBufferId: 'buffer-1-denoised-abc',
                originalAudioBufferId: 'buffer-1',
                denoisedAudioBufferId: 'buffer-1-denoised-abc',
                expectedAudioBufferId: 'buffer-1',
                expectedOriginalAudioBufferId: 'buffer-1',
                expectedDenoisedAudioBufferId: 'buffer-1-denoised-abc',
            },
        });
    });

    it('notifies the user if switching A/B audio rejects unexpectedly', async () => {
        vi.mocked(executeUserAppAction).mockRejectedValueOnce(new Error('unexpected failure'));
        const denoisedClip = {
            ...defaultProps.clip,
            audioBufferId: 'buffer-1-denoised-abc',
            originalAudioBufferId: 'buffer-1',
            denoisedAudioBufferId: 'buffer-1-denoised-abc',
        };
        render(<ClipAudioAiSection clip={denoisedClip} trackId="track-1" />);
        fireEvent.click(screen.getByRole('button', { name: 'Listen to original audio' }));
        await waitFor(() => {
            expect(notifyUser).toHaveBeenCalledWith('Failed to switch clip audio', 'error');
        });
    });

    it('should not render original and denoised controls when the clip has no denoise A/B pair', () => {
        render(<ClipAudioAiSection {...defaultProps} />);

        expect(screen.queryByRole('button', { name: 'Listen to original audio' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Listen to denoised audio' })).not.toBeInTheDocument();
    });

    it('dispatches handleAiDenoiseClip with clip.id and normalized strength', () => {
        render(<ClipAudioAiSection {...defaultProps} />);

        fireEvent.click(screen.getByRole('button', { name: /Apply Denoise/ }));

        expect(handleAiDenoiseClip).toHaveBeenCalledWith('clip-1', 0.7);
    });

    it('keeps the progress of a running denoise readable on its disabled key', () => {
        vi.mocked(handleAiDenoiseClip).mockReturnValueOnce(new Promise(() => {}));
        render(<ClipAudioAiSection {...defaultProps} />);

        fireEvent.click(screen.getByRole('button', { name: /Apply Denoise/ }));

        expect(screen.getByRole('button', { name: /Denoising…/ })).toBeDisabled();
        expect(screen.getByText('Denoising…')).toHaveClass('text-text-secondary!');
    });

    it('keeps the progress of a running conversion readable on its disabled key', () => {
        vi.mocked(polyphonicAudioToMidi).mockReturnValueOnce(new Promise(() => {}));
        render(<ClipAudioAiSection {...defaultProps} />);

        fireEvent.click(screen.getByRole('button', { name: /Audio → MIDI \(Poly\)/ }));

        expect(screen.getByRole('button', { name: /Converting…/ })).toBeDisabled();
        expect(screen.getByText('Converting…')).toHaveClass('text-text-secondary!');
    });

    // Analysis runs inside the click, so the busy words are never painted. Flushing mid-analysis renders them.
    it('gives the words of the busy Analyze key the readable class', () => {
        let busyClassName: string | undefined;
        vi.mocked(summarizeFeatures).mockImplementationOnce(() => {
            flushSync(() => undefined);
            busyClassName = screen.getByText('Analyzing…').className;
            return null;
        });
        render(<ClipAudioAiSection {...defaultProps} />);

        fireEvent.click(screen.getByRole('button', { name: /Analyze Clip/ }));

        expect(busyClassName).toContain('text-text-secondary!');
    });

    it('does not advertise unavailable stem separation', () => {
        render(<ClipAudioAiSection {...defaultProps} />);
        expect(screen.queryByText('Separate Stems')).not.toBeInTheDocument();
    });

    it('should render MIDI (Basic) button', () => {
        render(<ClipAudioAiSection {...defaultProps} />);
        expect(screen.getByText('MIDI (Basic)')).toBeInTheDocument();
    });

    it.each([true, false])('waits for Basic commit before notifying outcome %s', async (converted) => {
        let release!: (result: boolean) => void;
        vi.mocked(audioToMidi).mockReturnValueOnce(
            new Promise((resolve) => {
                release = resolve;
            })
        );
        render(<ClipAudioAiSection {...defaultProps} />);
        fireEvent.click(screen.getByText('MIDI (Basic)'));
        expect(audioToMidi).toHaveBeenCalledWith({ clipId: 'clip-1', trackId: 'track-1' });
        expect(notifyAiChange).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();
        await act(async () => {
            release(converted);
        });
        if (converted) {
            expect(notifyAiChange).toHaveBeenCalledWith('Audio converted to MIDI', [
                'New MIDI clip created from detected onsets',
            ]);
            expect(notifyUser).not.toHaveBeenCalled();
        } else {
            expect(notifyAiChange).not.toHaveBeenCalled();
            expect(notifyUser).toHaveBeenCalledWith('Audio to MIDI conversion failed', 'error');
        }
    });

    it.each([true, false])('waits for polyphonic insertion before notifying outcome %s', async (converted) => {
        const analysis = {
            notes: [{ pitchMidi: 60, startTimeSeconds: 0.2, durationSeconds: 0.3, amplitude: 0.8 }],
            sourceClip: { startBeat: 0, endBeat: 4, name: 'Clip', projectRevision: 'source-revision' },
        };
        vi.mocked(polyphonicAudioToMidi).mockResolvedValueOnce(analysis);
        let release!: (result: Awaited<ReturnType<typeof insertPolyphonicMidiNotes>>) => void;
        vi.mocked(insertPolyphonicMidiNotes).mockReturnValueOnce(
            new Promise((resolve) => {
                release = resolve;
            })
        );
        render(<ClipAudioAiSection {...defaultProps} />);
        fireEvent.click(screen.getByRole('button', { name: /Audio → MIDI \(Poly\)/ }));
        await waitFor(() =>
            expect(insertPolyphonicMidiNotes).toHaveBeenCalledWith(analysis.notes, analysis.sourceClip, 'track-1')
        );
        expect(notifyAiChange).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();
        await act(async () => {
            release(converted ? { clipId: 'created', trackId: 'created-track' } : null);
        });
        if (converted) {
            expect(notifyAiChange).toHaveBeenCalledWith('Polyphonic MIDI conversion complete', [
                'Detected 1 polyphonic notes',
                'New MIDI track and clip created',
            ]);
            expect(notifyUser).not.toHaveBeenCalled();
        } else {
            expect(notifyAiChange).not.toHaveBeenCalled();
            expect(notifyUser).toHaveBeenCalledWith('Polyphonic conversion failed', 'error');
        }
    });

    it('should render Polyphonic MIDI section', () => {
        render(<ClipAudioAiSection {...defaultProps} />);
        expect(screen.getByText('Polyphonic MIDI (AI)')).toBeInTheDocument();
    });

    it('should render Audio Analysis section', () => {
        render(<ClipAudioAiSection {...defaultProps} />);
        expect(screen.getByText('Audio Analysis')).toBeInTheDocument();
    });

    it('should render analyze clip button', () => {
        render(<ClipAudioAiSection {...defaultProps} />);
        expect(screen.getByRole('button', { name: /Analyze Clip/ })).toBeInTheDocument();
    });

    it('renders unavailable spectral readouts without NaN for silent audio across repeated analyses', () => {
        vi.mocked(summarizeFeatures).mockReturnValue({
            avgRms: 0,
            peakRms: 0,
            avgSpectralCentroid: Number.NaN,
            avgSpectralFlatness: Number.NaN,
            avgZcr: 0,
            chromaProfile: Array.from({ length: 12 }, () => 0),
            frameCount: 86,
        });
        vi.mocked(detectDominantPitch).mockReturnValue(null);

        render(<ClipAudioAiSection {...defaultProps} />);
        const analyzeButton = screen.getByRole('button', { name: /Analyze Clip/ });

        fireEvent.click(analyzeButton);
        expect(screen.getByText('RMS: 0.000 | Brightness: unavailable | Tonality: unavailable')).toBeInTheDocument();
        expect(screen.queryByText(/NaN/)).not.toBeInTheDocument();

        fireEvent.click(analyzeButton);
        expect(screen.getByText('RMS: 0.000 | Brightness: unavailable | Tonality: unavailable')).toBeInTheDocument();
        expect(screen.queryByText(/NaN/)).not.toBeInTheDocument();
    });

    it('renders formatted measurements and dominant pitch for an ordinary clip', () => {
        vi.mocked(summarizeFeatures).mockReturnValue({
            avgRms: 0.25,
            peakRms: 0.61,
            avgSpectralCentroid: 1800,
            avgSpectralFlatness: 0.4,
            avgZcr: 0.11,
            chromaProfile: Array.from({ length: 12 }, () => 0.5),
            frameCount: 930,
        });
        vi.mocked(detectDominantPitch).mockReturnValue({
            noteName: 'C4',
            frequency: 261.6,
            clarity: 0.93,
            midiPitch: 60,
            timeSec: 0,
        });

        render(<ClipAudioAiSection {...defaultProps} />);
        fireEvent.click(screen.getByRole('button', { name: /Analyze Clip/ }));

        expect(screen.getByText('RMS: 0.250 | Brightness: 1800 Hz | Tonality: 0.60')).toBeInTheDocument();
        expect(screen.getByText('Dominant: C4 (261.6 Hz, 93% clarity)')).toBeInTheDocument();
    });

    it('replaces analysis and clears stale pitch when re-analyzing a silent clip', () => {
        vi.mocked(summarizeFeatures)
            .mockReturnValueOnce({
                avgRms: 0.25,
                peakRms: 0.61,
                avgSpectralCentroid: 1800,
                avgSpectralFlatness: 0.4,
                avgZcr: 0.11,
                chromaProfile: Array.from({ length: 12 }, () => 0.5),
                frameCount: 930,
            })
            .mockReturnValueOnce({
                avgRms: 0,
                peakRms: 0,
                avgSpectralCentroid: Number.NaN,
                avgSpectralFlatness: Number.NaN,
                avgZcr: 0,
                chromaProfile: Array.from({ length: 12 }, () => 0),
                frameCount: 86,
            });
        vi.mocked(detectDominantPitch)
            .mockReturnValueOnce({
                noteName: 'C4',
                frequency: 261.6,
                clarity: 0.93,
                midiPitch: 60,
                timeSec: 0,
            })
            .mockReturnValueOnce(null);

        render(<ClipAudioAiSection {...defaultProps} />);
        const analyzeButton = screen.getByRole('button', { name: /Analyze Clip/ });

        fireEvent.click(analyzeButton);
        expect(screen.getByText('RMS: 0.250 | Brightness: 1800 Hz | Tonality: 0.60')).toBeInTheDocument();
        expect(screen.getByText('Dominant: C4 (261.6 Hz, 93% clarity)')).toBeInTheDocument();

        fireEvent.click(analyzeButton);
        expect(screen.getByText('RMS: 0.000 | Brightness: unavailable | Tonality: unavailable')).toBeInTheDocument();
        expect(screen.queryByText(/Dominant:/)).not.toBeInTheDocument();
    });

    it('clears stale analysis and pitch readouts when re-analysis returns null', () => {
        vi.mocked(summarizeFeatures)
            .mockReturnValueOnce({
                avgRms: 0.25,
                peakRms: 0.61,
                avgSpectralCentroid: 1800,
                avgSpectralFlatness: 0.4,
                avgZcr: 0.11,
                chromaProfile: Array.from({ length: 12 }, () => 0.5),
                frameCount: 930,
            })
            .mockReturnValueOnce(null);
        vi.mocked(detectDominantPitch)
            .mockReturnValueOnce({
                noteName: 'C4',
                frequency: 261.6,
                clarity: 0.93,
                midiPitch: 60,
                timeSec: 0,
            })
            .mockReturnValueOnce(null);

        render(<ClipAudioAiSection {...defaultProps} />);
        const analyzeButton = screen.getByRole('button', { name: /Analyze Clip/ });

        fireEvent.click(analyzeButton);
        expect(screen.getByText('RMS: 0.250 | Brightness: 1800 Hz | Tonality: 0.60')).toBeInTheDocument();
        expect(screen.getByText('Dominant: C4 (261.6 Hz, 93% clarity)')).toBeInTheDocument();

        fireEvent.click(analyzeButton);
        expect(screen.queryByText(/RMS:/)).not.toBeInTheDocument();
        expect(screen.queryByText(/Dominant:/)).not.toBeInTheDocument();
    });

    it('marks only non-finite descriptors unavailable for partial summaries', () => {
        vi.mocked(summarizeFeatures)
            .mockReturnValueOnce({
                avgRms: 0.1,
                peakRms: 0.2,
                avgSpectralCentroid: Number.NaN,
                avgSpectralFlatness: 0.2,
                avgZcr: 0.05,
                chromaProfile: Array.from({ length: 12 }, () => 0),
                frameCount: 100,
            })
            .mockReturnValueOnce({
                avgRms: Number.POSITIVE_INFINITY,
                peakRms: Number.POSITIVE_INFINITY,
                avgSpectralCentroid: 900,
                avgSpectralFlatness: Number.NEGATIVE_INFINITY,
                avgZcr: 0.05,
                chromaProfile: Array.from({ length: 12 }, () => 0),
                frameCount: 100,
            });
        vi.mocked(detectDominantPitch).mockReturnValue(null);

        render(<ClipAudioAiSection {...defaultProps} />);
        const analyzeButton = screen.getByRole('button', { name: /Analyze Clip/ });

        fireEvent.click(analyzeButton);
        expect(screen.getByText('RMS: 0.100 | Brightness: unavailable | Tonality: 0.80')).toBeInTheDocument();

        fireEvent.click(analyzeButton);
        expect(screen.getByText('RMS: unavailable | Brightness: 900 Hz | Tonality: unavailable')).toBeInTheDocument();
    });

    it('clamps tonality to the unit range when spectral flatness overshoots', () => {
        vi.mocked(summarizeFeatures)
            .mockReturnValueOnce({
                avgRms: 0.2,
                peakRms: 0.4,
                avgSpectralCentroid: 1200,
                avgSpectralFlatness: 1.0000000000001321,
                avgZcr: 0.1,
                chromaProfile: Array.from({ length: 12 }, () => 0),
                frameCount: 100,
            })
            .mockReturnValueOnce({
                avgRms: 0.2,
                peakRms: 0.4,
                avgSpectralCentroid: 1200,
                avgSpectralFlatness: -0.01,
                avgZcr: 0.1,
                chromaProfile: Array.from({ length: 12 }, () => 0),
                frameCount: 100,
            });
        vi.mocked(detectDominantPitch).mockReturnValue(null);

        render(<ClipAudioAiSection {...defaultProps} />);
        const analyzeButton = screen.getByRole('button', { name: /Analyze Clip/ });

        fireEvent.click(analyzeButton);
        expect(screen.getByText('RMS: 0.200 | Brightness: 1200 Hz | Tonality: 0.00')).toBeInTheDocument();

        fireEvent.click(analyzeButton);
        expect(screen.getByText('RMS: 0.200 | Brightness: 1200 Hz | Tonality: 1.00')).toBeInTheDocument();
    });
});
