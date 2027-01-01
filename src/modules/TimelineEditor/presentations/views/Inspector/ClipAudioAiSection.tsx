import { type ReactElement, useState } from 'react';

import { Sparkles, Volume2, VolumeX, Loader2, Music, BarChart3 } from 'lucide-react';

import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Slider } from '#/components/ui/slider';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { handleAiDenoiseClip } from '#/modules/AiGeneration/useCases';
import { notifyAiChange } from '#/modules/AiRuntime/useCases';
import {
    polyphonicAudioToMidi,
    insertPolyphonicMidiNotes,
    detectDominantPitch,
    summarizeFeatures,
    audioToMidi,
} from '#/modules/AudioAnalysis/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { READABLE_WHEN_UNAVAILABLE_CLASS_NAME } from '#/utils/Styles/readableText';

import { type Clip } from '../../../models/TrackViewTypes';
import { ControlHeader } from '../../components/Inspector/ControlHeader';

type ClipAudioAiSectionProps = {
    clip: Clip;
    trackId: string;
};

function formatClipAnalysisSummary(summary: NonNullable<ReturnType<typeof summarizeFeatures>>): string {
    const rms = Number.isFinite(summary.avgRms) ? summary.avgRms.toFixed(3) : 'unavailable';
    const brightness = Number.isFinite(summary.avgSpectralCentroid)
        ? `${summary.avgSpectralCentroid.toFixed(0)} Hz`
        : 'unavailable';
    let tonality = 'unavailable';
    if (Number.isFinite(summary.avgSpectralFlatness)) {
        tonality = Math.min(1, Math.max(0, 1 - summary.avgSpectralFlatness)).toFixed(2);
    }

    return `RMS: ${rms} | Brightness: ${brightness} | Tonality: ${tonality}`;
}

export const ClipAudioAiSection = ({ clip, trackId }: ClipAudioAiSectionProps): ReactElement => {
    const [denoiseStrength, setDenoiseStrength] = useState(70);
    const [isDenoising, setIsDenoising] = useState(false);
    const [isAnalyzing, setIsAnalyzing] = useState(false);
    const [isConvertingPoly, setIsConvertingPoly] = useState(false);
    const [analysisResult, setAnalysisResult] = useState<string | null>(null);
    const [pitchResult, setPitchResult] = useState<string | null>(null);

    const hasDenoised = Boolean(
        clip.originalAudioBufferId &&
        clip.denoisedAudioBufferId &&
        (clip.audioBufferId === clip.originalAudioBufferId || clip.audioBufferId === clip.denoisedAudioBufferId)
    );
    const abMode: 'original' | 'processed' =
        hasDenoised && clip.audioBufferId === clip.denoisedAudioBufferId ? 'processed' : 'original';

    const switchDenoiseMode = (target: 'original' | 'processed'): void => {
        if (!hasDenoised || !clip.audioBufferId || !clip.originalAudioBufferId || !clip.denoisedAudioBufferId) {
            return;
        }
        const targetBufferId = target === 'processed' ? clip.denoisedAudioBufferId : clip.originalAudioBufferId;
        void executeUserAppAction({
            type: 'setClipDenoiseAudio',
            payload: {
                clipId: clip.id,
                audioBufferId: targetBufferId,
                originalAudioBufferId: clip.originalAudioBufferId,
                denoisedAudioBufferId: clip.denoisedAudioBufferId,
                expectedAudioBufferId: clip.audioBufferId,
                expectedOriginalAudioBufferId: clip.originalAudioBufferId,
                expectedDenoisedAudioBufferId: clip.denoisedAudioBufferId,
            },
        }).catch(() => {
            notifyUser('Failed to switch clip audio', 'error');
        });
    };

    const handleDenoise = async (): Promise<void> => {
        if (!clip.audioBufferId) {
            notifyUser('Denoise failed', 'error');
            return;
        }
        setIsDenoising(true);
        try {
            await handleAiDenoiseClip(clip.id, denoiseStrength / 100);
            notifyAiChange('Denoise complete', [
                `Applied ${denoiseStrength}% noise reduction`,
                'Toggle A/B to compare original and processed',
            ]);
        } catch {
            notifyUser('Denoise failed', 'error');
        } finally {
            setIsDenoising(false);
        }
    };

    const handleAnalyze = (): void => {
        setIsAnalyzing(true);
        try {
            const bufferId = clip.audioBufferId ?? clip.id;
            const summary = summarizeFeatures(bufferId);
            const pitch = detectDominantPitch(bufferId);
            setAnalysisResult(summary ? formatClipAnalysisSummary(summary) : null);
            setPitchResult(
                pitch
                    ? `Dominant: ${pitch.noteName} (${pitch.frequency.toFixed(1)} Hz, ${(pitch.clarity * 100).toFixed(0)}% clarity)`
                    : null
            );
        } finally {
            setIsAnalyzing(false);
        }
    };

    const handlePolyMidi = async (): Promise<void> => {
        setIsConvertingPoly(true);
        try {
            const result = await polyphonicAudioToMidi({ clipId: clip.id });
            if (result) {
                const inserted = await insertPolyphonicMidiNotes(result.notes, result.sourceClip, trackId);
                if (!inserted) {
                    notifyUser('Polyphonic conversion failed', 'error');
                    return;
                }
                notifyAiChange('Polyphonic MIDI conversion complete', [
                    `Detected ${result.notes.length} polyphonic notes`,
                    'New MIDI track and clip created',
                ]);
            } else {
                notifyUser('No notes detected in audio', 'warning');
            }
        } catch (error) {
            notifyUser(error instanceof Error ? error.message : 'Polyphonic conversion failed', 'error');
        } finally {
            setIsConvertingPoly(false);
        }
    };

    return (
        <section>
            <DawHeaderBand
                compact
                placement="inPanel"
                title="AI Actions"
                startSlot={<Sparkles className="size-3 text-[var(--color-accent-lavender)]" aria-hidden="true" />}
            />
            <Stack gap={3}>
                <Stack gap={2} className="bg-surface-raised/50 rounded-md p-2 border border-border/30">
                    <Row justify="between">
                        <span className="text-[10px] font-medium text-foreground/90">Denoise</span>
                        {hasDenoised ? (
                            <DawKeySlot>
                                <Tooltip>
                                    <TooltipTrigger asChild>
                                        <Button
                                            variant="segment"
                                            size="icon-sm"
                                            aria-pressed={abMode === 'original'}
                                            onClick={() => switchDenoiseMode('original')}
                                            aria-label="Listen to original audio"
                                        >
                                            <Volume2 className="size-3" />
                                        </Button>
                                    </TooltipTrigger>
                                    <TooltipContent>Original (A)</TooltipContent>
                                </Tooltip>
                                <Tooltip>
                                    <TooltipTrigger asChild>
                                        <Button
                                            variant="segment"
                                            size="icon-sm"
                                            aria-pressed={abMode === 'processed'}
                                            onClick={() => switchDenoiseMode('processed')}
                                            aria-label="Listen to denoised audio"
                                        >
                                            <VolumeX className="size-3" />
                                        </Button>
                                    </TooltipTrigger>
                                    <TooltipContent>Denoised (B)</TooltipContent>
                                </Tooltip>
                            </DawKeySlot>
                        ) : null}
                    </Row>
                    <Stack gap={1}>
                        <ControlHeader label="Strength" value={`${denoiseStrength}%`} valueClassName="font-normal" />
                        <Slider
                            value={[denoiseStrength]}
                            onValueChange={([value]) => setDenoiseStrength(value!)}
                            min={10}
                            max={100}
                            step={5}
                            aria-label="Denoise strength"
                        />
                    </Stack>
                    <Button
                        variant="default"
                        size="xs"
                        className="w-full h-6 bg-[var(--color-accent-lavender)]/(--label-tint-share) hover:bg-[var(--color-accent-lavender)]/(--label-tint-hover-share) text-[var(--color-accent-lavender)]"
                        onClick={handleDenoise}
                        disabled={isDenoising}
                    >
                        {isDenoising ? (
                            <>
                                <Loader2 className="size-3 mr-1 animate-spin" />
                                <span className={READABLE_WHEN_UNAVAILABLE_CLASS_NAME}>Denoising…</span>
                            </>
                        ) : (
                            <>
                                <Sparkles className="size-3 mr-1" /> Apply Denoise
                            </>
                        )}
                    </Button>
                </Stack>

                <Row align="stretch" gap={1}>
                    <Button
                        variant="ghost"
                        size="xs"
                        className="flex-1 h-6 text-[10px] text-[var(--color-accent-lavender)] hover:bg-[var(--color-accent-lavender)]/20"
                        onClick={async () => {
                            const converted = await audioToMidi({ clipId: clip.id, trackId });
                            if (converted) {
                                notifyAiChange('Audio converted to MIDI', [
                                    'New MIDI clip created from detected onsets',
                                ]);
                            } else {
                                notifyUser('Audio to MIDI conversion failed', 'error');
                            }
                        }}
                    >
                        MIDI (Basic)
                    </Button>
                </Row>

                <Stack gap={1.5} className="bg-surface-raised/50 rounded-md p-2 border border-border/30">
                    <Row gap={1.5}>
                        <Music className="size-3 text-[var(--color-accent-lavender)]" aria-hidden="true" />
                        <span className="text-[10px] font-medium text-foreground/90">Polyphonic MIDI (AI)</span>
                    </Row>
                    <p className="text-[9px] text-muted-foreground leading-relaxed">
                        Neural network detects chords, melodies, and pitch bends.
                    </p>
                    <Button
                        variant="default"
                        size="xs"
                        className="w-full h-6 bg-[var(--color-accent-lavender)]/(--label-tint-share) hover:bg-[var(--color-accent-lavender)]/(--label-tint-hover-share) text-[var(--color-accent-lavender)]"
                        onClick={handlePolyMidi}
                        disabled={isConvertingPoly}
                    >
                        {isConvertingPoly ? (
                            <>
                                <Loader2 className="size-3 mr-1 animate-spin" />
                                <span className={READABLE_WHEN_UNAVAILABLE_CLASS_NAME}>Converting…</span>
                            </>
                        ) : (
                            <>
                                <Music className="size-3 mr-1" /> Audio → MIDI (Poly)
                            </>
                        )}
                    </Button>
                </Stack>

                <Stack gap={1.5} className="bg-surface-raised/50 rounded-md p-2 border border-border/30">
                    <Row gap={1.5}>
                        <BarChart3 className="size-3 text-[var(--color-accent-lavender)]" aria-hidden="true" />
                        <span className="text-[10px] font-medium text-foreground/90">Audio Analysis</span>
                    </Row>
                    <Button
                        variant="default"
                        size="xs"
                        className="w-full h-6 bg-[var(--color-accent-lavender)]/(--label-tint-share) hover:bg-[var(--color-accent-lavender)]/(--label-tint-hover-share) text-[var(--color-accent-lavender)]"
                        onClick={handleAnalyze}
                        disabled={isAnalyzing}
                    >
                        {isAnalyzing ? (
                            <>
                                <Loader2 className="size-3 mr-1 animate-spin" />
                                <span className={READABLE_WHEN_UNAVAILABLE_CLASS_NAME}>Analyzing…</span>
                            </>
                        ) : (
                            <>
                                <BarChart3 className="size-3 mr-1" /> Analyze Clip
                            </>
                        )}
                    </Button>
                    {analysisResult ? (
                        <p className="text-[9px] text-muted-foreground font-mono leading-relaxed">{analysisResult}</p>
                    ) : null}
                    {pitchResult ? (
                        <p className="text-[9px] text-[var(--color-state-success)]/(--label-soft-share) font-mono">
                            {pitchResult}
                        </p>
                    ) : null}
                </Stack>
            </Stack>
        </section>
    );
};
