import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { handleAiDenoiseClip } from '#/modules/AiGeneration/useCases';
import { notifyAiChange } from '#/modules/AiRuntime/useCases';
import { audioToMidi, insertPolyphonicMidiNotes, polyphonicAudioToMidi } from '#/modules/AudioAnalysis/useCases';
import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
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
            aria-pressed={ariaPressed}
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

// Non-spread listing of getCachedAudioBuffer — ClipAudioAiSection imports it for the denoised-buffer A/B controls.
vi.mock('#/modules/AudioEngine/useCases', () => ({ getCachedAudioBuffer: vi.fn(() => null) }));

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
        vi.mocked(getCachedAudioBuffer).mockReturnValue(null);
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

    it('should render original and denoised controls when the denoised buffer is cached', () => {
        const denoised_audio_buffer = {
            duration: 1,
            length: 1,
            numberOfChannels: 1,
            sampleRate: 48_000,
            copyFromChannel: vi.fn(),
            copyToChannel: vi.fn(),
            getChannelData: vi.fn(() => new Float32Array(1)),
        } satisfies AudioBuffer;
        vi.mocked(getCachedAudioBuffer).mockReturnValue(denoised_audio_buffer);

        render(<ClipAudioAiSection {...defaultProps} />);

        expect(getCachedAudioBuffer).toHaveBeenCalledWith({ bufferId: 'buffer-1-denoised' });
        expect(screen.getByRole('button', { name: 'Listen to original audio' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Listen to denoised audio' })).toBeInTheDocument();
    });

    it('announces which of the original and denoised audio is on', () => {
        vi.mocked(getCachedAudioBuffer).mockReturnValue({
            duration: 1,
            length: 1,
            numberOfChannels: 1,
            sampleRate: 48_000,
            copyFromChannel: vi.fn(),
            copyToChannel: vi.fn(),
            getChannelData: vi.fn(() => new Float32Array(1)),
        } satisfies AudioBuffer);
        render(<ClipAudioAiSection {...defaultProps} />);
        const original = screen.getByRole('button', { name: 'Listen to original audio' });
        const denoised = screen.getByRole('button', { name: 'Listen to denoised audio' });
        const before = [original.getAttribute('aria-pressed'), denoised.getAttribute('aria-pressed')];
        expect(before.toSorted()).toEqual(['false', 'true']);

        fireEvent.click(original);
        expect(original).toHaveAttribute('aria-pressed', 'true');
        expect(denoised).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(denoised);
        expect(original).toHaveAttribute('aria-pressed', 'false');
        expect(denoised).toHaveAttribute('aria-pressed', 'true');
    });

    it('should not render original and denoised controls when the denoised buffer is missing', () => {
        render(<ClipAudioAiSection {...defaultProps} />);

        expect(getCachedAudioBuffer).toHaveBeenCalledWith({ bufferId: 'buffer-1-denoised' });
        expect(screen.queryByRole('button', { name: 'Listen to original audio' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Listen to denoised audio' })).not.toBeInTheDocument();
    });

    it('denoises the buffer the A/B controls read back: key round-trip on audioBufferId', () => {
        // The A/B `hasDenoised` check reads `${clip.audioBufferId}-denoised`
        // (asserted above), so Apply Denoise must key the write on the same
        // audioBufferId — not clip.id — or the result is orphaned in the cache.
        render(<ClipAudioAiSection {...defaultProps} />);

        fireEvent.click(screen.getByRole('button', { name: /Apply Denoise/ }));

        expect(handleAiDenoiseClip).toHaveBeenCalledWith('buffer-1', 0.7);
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
});
