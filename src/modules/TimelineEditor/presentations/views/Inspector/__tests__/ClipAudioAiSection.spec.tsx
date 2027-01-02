import { type ReactNode } from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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

import { ClipAnalyzeFoldRow, ClipAudioAiSection } from '../ClipAudioAiSection';

vi.mock('#/components/daw/DawKeySlot', () => ({
    DawKeySlot: ({
        children,
        role,
        'aria-label': ariaLabel,
    }: {
        children: ReactNode;
        role?: string;
        'aria-label'?: string;
    }) => (
        <div role={role} aria-label={ariaLabel}>
            {children}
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
        role,
        'aria-label': ariaLabel,
        'aria-checked': ariaChecked,
        'aria-expanded': ariaExpanded,
    }: {
        children: ReactNode;
        onClick?: () => void;
        disabled?: boolean;
        variant?: string;
        size?: string;
        className?: string;
        role?: string;
        'aria-label'?: string;
        'aria-checked'?: boolean;
        'aria-expanded'?: boolean;
    }) => (
        <button
            type="button"
            role={role}
            onClick={onClick}
            disabled={disabled}
            data-variant={variant}
            data-size={size}
            className={className}
            aria-label={ariaLabel}
            aria-checked={ariaChecked}
            aria-expanded={ariaExpanded}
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

// Non-spread listing of handleAiDenoiseClip — ClipAudioAiSection imports it for Apply Denoise.
vi.mock('#/modules/AiGeneration/useCases', () => ({
    handleAiDenoiseClip: vi.fn(),
}));

// Non-spread listing of notifyAiChange for denoise, One voice, and Chords toasts.
vi.mock('#/modules/AiRuntime/useCases', () => ({ notifyAiChange: vi.fn() }));

// Non-spread listing of executeUserAppAction — ClipAudioAiSection imports it for A/B denoise switching.
vi.mock('#/modules/Command/useCases', () => ({ executeUserAppAction: vi.fn(() => Promise.resolve()) }));

// Non-spread listing of audio analysis use cases for One voice, Chords, and Analyze Clip.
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

    it('renders Denoise and Make notes from audio sections', () => {
        render(<ClipAudioAiSection {...defaultProps} />);
        expect(screen.getByText('Denoise')).toBeInTheDocument();
        expect(screen.getByLabelText('Denoise strength')).toBeInTheDocument();
        expect(screen.getByText('70%')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Apply' })).toBeInTheDocument();
        expect(screen.getByText('Make notes from audio')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'One voice' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Chords' })).toBeInTheDocument();
    });

    it('renders disabled Original and Denoised radio controls when clip has no denoise A/B pair', () => {
        render(<ClipAudioAiSection {...defaultProps} />);

        const original = screen.getByRole('radio', { name: 'Original' });
        const denoised = screen.getByRole('radio', { name: 'Denoised' });
        expect(original).toBeDisabled();
        expect(denoised).toBeDisabled();
        expect(original).toHaveAttribute('aria-checked', 'true');
        expect(denoised).toHaveAttribute('aria-checked', 'false');
    });

    it('derives A/B aria-checked state from clip.audioBufferId and dispatches setClipDenoiseAudio on toggle', () => {
        const denoisedClip = {
            ...defaultProps.clip,
            audioBufferId: 'buffer-1-denoised-abc',
            originalAudioBufferId: 'buffer-1',
            denoisedAudioBufferId: 'buffer-1-denoised-abc',
        };
        const { rerender } = render(<ClipAudioAiSection clip={denoisedClip} trackId="track-1" />);
        const original = screen.getByRole('radio', { name: 'Original' });
        const denoised = screen.getByRole('radio', { name: 'Denoised' });
        expect(original).toBeEnabled();
        expect(denoised).toBeEnabled();
        expect(original).toHaveAttribute('aria-checked', 'false');
        expect(denoised).toHaveAttribute('aria-checked', 'true');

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
        expect(screen.getByRole('radio', { name: 'Original' })).toHaveAttribute('aria-checked', 'true');
        expect(screen.getByRole('radio', { name: 'Denoised' })).toHaveAttribute('aria-checked', 'false');

        fireEvent.click(screen.getByRole('radio', { name: 'Denoised' }));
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
        fireEvent.click(screen.getByRole('radio', { name: 'Original' }));
        await waitFor(() => {
            expect(notifyUser).toHaveBeenCalledWith('Failed to switch clip audio', 'error');
        });
    });

    it('dispatches handleAiDenoiseClip with clip.id and normalized strength', () => {
        render(<ClipAudioAiSection {...defaultProps} />);

        fireEvent.click(screen.getByRole('button', { name: 'Apply' }));

        expect(handleAiDenoiseClip).toHaveBeenCalledWith('clip-1', 0.7);
    });

    it('disables Apply button with Denoising… while running', () => {
        vi.mocked(handleAiDenoiseClip).mockReturnValueOnce(new Promise(() => {}));
        render(<ClipAudioAiSection {...defaultProps} />);

        fireEvent.click(screen.getByRole('button', { name: 'Apply' }));

        expect(screen.getByRole('button', { name: 'Denoising…' })).toBeDisabled();
    });

    it('disables Chords button with Converting… while running', () => {
        vi.mocked(polyphonicAudioToMidi).mockReturnValueOnce(new Promise(() => {}));
        render(<ClipAudioAiSection {...defaultProps} />);

        fireEvent.click(screen.getByRole('button', { name: 'Chords' }));

        expect(screen.getByRole('button', { name: 'Converting…' })).toBeDisabled();
    });

    it('does not advertise unavailable stem separation', () => {
        render(<ClipAudioAiSection {...defaultProps} />);
        expect(screen.queryByText('Separate Stems')).not.toBeInTheDocument();
    });

    it('waits for One voice commit before notifying success', async () => {
        let release!: (result: boolean) => void;
        vi.mocked(audioToMidi).mockReturnValueOnce(
            new Promise((resolve) => {
                release = resolve;
            })
        );
        render(<ClipAudioAiSection {...defaultProps} />);
        fireEvent.click(screen.getByRole('button', { name: 'One voice' }));
        expect(audioToMidi).toHaveBeenCalledWith({ clipId: 'clip-1', trackId: 'track-1' });
        expect(notifyAiChange).not.toHaveBeenCalled();

        await act(async () => {
            release(true);
        });
        expect(notifyAiChange).toHaveBeenCalledWith('Audio converted to MIDI', [
            'New MIDI clip created from detected onsets',
        ]);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('waits for One voice commit before notifying failure', async () => {
        let release!: (result: boolean) => void;
        vi.mocked(audioToMidi).mockReturnValueOnce(
            new Promise((resolve) => {
                release = resolve;
            })
        );
        render(<ClipAudioAiSection {...defaultProps} />);
        fireEvent.click(screen.getByRole('button', { name: 'One voice' }));

        await act(async () => {
            release(false);
        });
        expect(notifyAiChange).not.toHaveBeenCalled();
        expect(notifyUser).toHaveBeenCalledWith('Audio to MIDI conversion failed', 'error');
    });

    it('waits for Chords polyphonic insertion before notifying success', async () => {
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
        fireEvent.click(screen.getByRole('button', { name: 'Chords' }));
        await waitFor(() =>
            expect(insertPolyphonicMidiNotes).toHaveBeenCalledWith(analysis.notes, analysis.sourceClip, 'track-1')
        );
        expect(notifyAiChange).not.toHaveBeenCalled();

        await act(async () => {
            release({ clipId: 'created', trackId: 'created-track' });
        });
        expect(notifyAiChange).toHaveBeenCalledWith('Polyphonic MIDI conversion complete', [
            'Detected 1 polyphonic notes',
            'New MIDI track and clip created',
        ]);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('waits for Chords polyphonic insertion before notifying failure', async () => {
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
        fireEvent.click(screen.getByRole('button', { name: 'Chords' }));
        await waitFor(() =>
            expect(insertPolyphonicMidiNotes).toHaveBeenCalledWith(analysis.notes, analysis.sourceClip, 'track-1')
        );

        await act(async () => {
            release(null);
        });
        expect(notifyAiChange).not.toHaveBeenCalled();
        expect(notifyUser).toHaveBeenCalledWith('Polyphonic conversion failed', 'error');
    });
});

describe('ClipAnalyzeFoldRow', () => {
    const clip = {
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
    };

    beforeEach(() => {
        vi.clearAllMocks();
    });

    function expandAnalyzeRow(): void {
        fireEvent.click(screen.getByRole('button', { name: /Analyze Clip/ }));
    }

    it('renders Not analyzed summary before analysis and expands to show Analyze Clip button', () => {
        render(<ClipAnalyzeFoldRow clip={clip} />);

        const foldButton = screen.getByRole('button', { name: /Analyze Clip/ });
        expect(foldButton).toHaveTextContent('Not analyzed');
        expect(foldButton).toHaveAttribute('aria-expanded', 'false');

        fireEvent.click(foldButton);
        expect(foldButton).toHaveAttribute('aria-expanded', 'true');
        expect(screen.getByRole('button', { name: 'Analyze Clip' })).toBeInTheDocument();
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

        render(<ClipAnalyzeFoldRow clip={clip} />);
        expandAnalyzeRow();
        const analyzeButton = screen.getByRole('button', { name: 'Analyze Clip' });

        fireEvent.click(analyzeButton);
        expect(screen.getByText('Analyzed')).toBeInTheDocument();
        expect(screen.getByText('RMS: 0.000 | Brightness: unavailable | Tonality: unavailable')).toBeInTheDocument();
        expect(screen.queryByText(/NaN/)).not.toBeInTheDocument();

        fireEvent.click(analyzeButton);
        expect(screen.getByText('RMS: 0.000 | Brightness: unavailable | Tonality: unavailable')).toBeInTheDocument();
        expect(screen.queryByText(/NaN/)).not.toBeInTheDocument();
    });

    it('renders formatted measurements, dominant pitch, and note summary for an ordinary clip', () => {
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

        render(<ClipAnalyzeFoldRow clip={clip} />);
        expandAnalyzeRow();
        fireEvent.click(screen.getByRole('button', { name: 'Analyze Clip' }));

        expect(screen.getByText('C4')).toBeInTheDocument();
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

        render(<ClipAnalyzeFoldRow clip={clip} />);
        expandAnalyzeRow();
        const analyzeButton = screen.getByRole('button', { name: 'Analyze Clip' });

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

        render(<ClipAnalyzeFoldRow clip={clip} />);
        expandAnalyzeRow();
        const analyzeButton = screen.getByRole('button', { name: 'Analyze Clip' });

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

        render(<ClipAnalyzeFoldRow clip={clip} />);
        expandAnalyzeRow();
        const analyzeButton = screen.getByRole('button', { name: 'Analyze Clip' });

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

        render(<ClipAnalyzeFoldRow clip={clip} />);
        expandAnalyzeRow();
        const analyzeButton = screen.getByRole('button', { name: 'Analyze Clip' });

        fireEvent.click(analyzeButton);
        expect(screen.getByText('RMS: 0.200 | Brightness: 1200 Hz | Tonality: 0.00')).toBeInTheDocument();

        fireEvent.click(analyzeButton);
        expect(screen.getByText('RMS: 0.200 | Brightness: 1200 Hz | Tonality: 1.00')).toBeInTheDocument();
    });
});
