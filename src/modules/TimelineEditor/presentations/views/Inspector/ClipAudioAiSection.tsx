import { type ReactElement, useState } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { Button } from '#/components/ui/button';
import { Slider } from '#/components/ui/slider';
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

import { type Clip } from '../../../models/TrackViewTypes';

import { claimRemoveKey } from './claimRemoveKey';
import { InspectorFoldRow } from './InspectorFoldRow';

type ClipAudioAiSectionProps = {
    clip: Clip;
    trackId: string;
};

type ClipAnalyzeFoldRowProps = {
    clip: Clip;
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

function formatPitchResult(pitch: NonNullable<ReturnType<typeof detectDominantPitch>>): string {
    const hz = pitch.frequency.toFixed(1);
    const clarityPct = (pitch.clarity * 100).toFixed(0);
    return `Dominant: ${pitch.noteName} (${hz} Hz, ${clarityPct}% clarity)`;
}

function readDenoiseAbState(clip: Clip): { hasDenoised: boolean; abMode: 'original' | 'processed' } {
    const matchesPair =
        clip.audioBufferId === clip.originalAudioBufferId || clip.audioBufferId === clip.denoisedAudioBufferId;
    const hasDenoised = Boolean(clip.originalAudioBufferId && clip.denoisedAudioBufferId && matchesPair);
    const isProcessed = hasDenoised && clip.audioBufferId === clip.denoisedAudioBufferId;
    return { hasDenoised, abMode: isProcessed ? 'processed' : 'original' };
}

function dispatchSwitchDenoiseMode(clip: Clip, target: 'original' | 'processed'): void {
    const { hasDenoised } = readDenoiseAbState(clip);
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
    }).catch((error: unknown) => {
        void error;
        notifyUser('Failed to switch clip audio', 'error');
    });
}

async function runBasicMidiConversion(clipId: string, trackId: string): Promise<void> {
    const converted = await audioToMidi({ clipId, trackId });
    if (converted) {
        notifyAiChange('Audio converted to MIDI', ['New MIDI clip created from detected onsets']);
        return;
    }
    notifyUser('Audio to MIDI conversion failed', 'error');
}

function readAnalysisSummary({
    hasAnalyzed,
    detectedNoteName,
}: {
    hasAnalyzed: boolean;
    detectedNoteName: string | null;
}): string {
    if (!hasAnalyzed) {
        return 'Not analyzed';
    }
    if (detectedNoteName !== null) {
        return detectedNoteName;
    }
    return 'Analyzed';
}

function useClipAudioAiHandlers(clip: Clip, trackId: string) {
    const [denoiseStrength, setDenoiseStrength] = useState(70);
    const [isDenoising, setIsDenoising] = useState(false);
    const [isConvertingPoly, setIsConvertingPoly] = useState(false);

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
        } catch (error) {
            void error;
            notifyUser('Denoise failed', 'error');
        } finally {
            setIsDenoising(false);
        }
    };

    const handlePolyMidi = async (): Promise<void> => {
        setIsConvertingPoly(true);
        try {
            const result = await polyphonicAudioToMidi({ clipId: clip.id });
            if (!result) {
                notifyUser('No notes detected in audio', 'warning');
                return;
            }
            const inserted = await insertPolyphonicMidiNotes(result.notes, result.sourceClip, trackId);
            if (!inserted) {
                notifyUser('Polyphonic conversion failed', 'error');
                return;
            }
            notifyAiChange('Polyphonic MIDI conversion complete', [
                `Detected ${result.notes.length} polyphonic notes`,
                'New MIDI track and clip created',
            ]);
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Polyphonic conversion failed';
            notifyUser(message, 'error');
        } finally {
            setIsConvertingPoly(false);
        }
    };

    return {
        denoiseStrength,
        setDenoiseStrength,
        isDenoising,
        isConvertingPoly,
        handleDenoise,
        handleBasicMidi: () => {
            void runBasicMidiConversion(clip.id, trackId);
        },
        handlePolyMidi,
    };
}

type DenoiseSectionProps = {
    clip: Clip;
    denoiseStrength: number;
    onStrengthChange: (value: number) => void;
    isDenoising: boolean;
    onApply: () => Promise<void>;
};

const DenoiseSection = ({
    clip,
    denoiseStrength,
    onStrengthChange,
    isDenoising,
    onApply,
}: DenoiseSectionProps): ReactElement => {
    const { hasDenoised, abMode } = readDenoiseAbState(clip);

    return (
        <section className="flex flex-col gap-2">
            <h3 className="text-xs leading-4 text-text-secondary">Denoise</h3>
            <div className="flex items-center gap-2.5">
                <div role="presentation" className="min-w-0 flex-1" onKeyDown={claimRemoveKey}>
                    <Slider
                        value={[denoiseStrength]}
                        onValueChange={([value]) => {
                            if (value !== undefined) {
                                onStrengthChange(value);
                            }
                        }}
                        min={10}
                        max={100}
                        step={5}
                        aria-label="Denoise strength"
                    />
                </div>
                <span className="w-8 shrink-0 text-right text-xs leading-4 tabular-nums text-text-primary">
                    {denoiseStrength}%
                </span>
            </div>
            <div className="flex items-center gap-2">
                <div className="min-w-0 flex-1">
                    <DawKeySlot fullWidth role="radiogroup" aria-label="Listen to">
                        <Button
                            variant="segment"
                            size="sm"
                            type="button"
                            role="radio"
                            aria-checked={abMode === 'original'}
                            disabled={!hasDenoised}
                            onClick={() => dispatchSwitchDenoiseMode(clip, 'original')}
                        >
                            Original
                        </Button>
                        <Button
                            variant="segment"
                            size="sm"
                            type="button"
                            role="radio"
                            aria-checked={abMode === 'processed'}
                            disabled={!hasDenoised}
                            onClick={() => dispatchSwitchDenoiseMode(clip, 'processed')}
                        >
                            Denoised
                        </Button>
                    </DawKeySlot>
                </div>
                <Button
                    variant="default"
                    size="bar"
                    lamp={false}
                    type="button"
                    onClick={onApply}
                    disabled={isDenoising}
                >
                    {isDenoising ? 'Denoising…' : 'Apply'}
                </Button>
            </div>
        </section>
    );
};

export const ClipAudioAiSection = ({ clip, trackId }: ClipAudioAiSectionProps): ReactElement => {
    const handlers = useClipAudioAiHandlers(clip, trackId);

    return (
        <div className="flex flex-col gap-4.5">
            <DenoiseSection
                clip={clip}
                denoiseStrength={handlers.denoiseStrength}
                onStrengthChange={handlers.setDenoiseStrength}
                isDenoising={handlers.isDenoising}
                onApply={handlers.handleDenoise}
            />
            <section className="flex flex-col gap-2">
                <h3 className="text-xs leading-4 text-text-secondary">Make notes from audio</h3>
                <div className="flex items-center gap-3">
                    <Button
                        variant="default"
                        size="bar"
                        grow
                        lamp={false}
                        type="button"
                        onClick={handlers.handleBasicMidi}
                    >
                        One voice
                    </Button>
                    <Button
                        variant="default"
                        size="bar"
                        grow
                        lamp={false}
                        type="button"
                        onClick={handlers.handlePolyMidi}
                        disabled={handlers.isConvertingPoly}
                    >
                        {handlers.isConvertingPoly ? 'Converting…' : 'Chords'}
                    </Button>
                </div>
            </section>
        </div>
    );
};

export const ClipAnalyzeFoldRow = ({ clip }: ClipAnalyzeFoldRowProps): ReactElement => {
    const [isAnalyzing, setIsAnalyzing] = useState(false);
    const [hasAnalyzed, setHasAnalyzed] = useState(false);
    const [detectedNoteName, setDetectedNoteName] = useState<string | null>(null);
    const [analysisResult, setAnalysisResult] = useState<string | null>(null);
    const [pitchResult, setPitchResult] = useState<string | null>(null);

    const handleAnalyze = (): void => {
        setIsAnalyzing(true);
        try {
            const bufferId = clip.audioBufferId ?? clip.id;
            const summary = summarizeFeatures(bufferId);
            const pitch = detectDominantPitch(bufferId);
            let nextAnalysis: string | null = null;
            if (summary !== null) {
                nextAnalysis = formatClipAnalysisSummary(summary);
            }
            let nextPitch: string | null = null;
            if (pitch !== null) {
                nextPitch = formatPitchResult(pitch);
            }
            setHasAnalyzed(true);
            setDetectedNoteName(pitch ? pitch.noteName : null);
            setAnalysisResult(nextAnalysis);
            setPitchResult(nextPitch);
        } finally {
            setIsAnalyzing(false);
        }
    };

    return (
        <InspectorFoldRow name="Analyze Clip" value={readAnalysisSummary({ hasAnalyzed, detectedNoteName })}>
            <div className="flex flex-col gap-2">
                <Button
                    variant="default"
                    size="bar"
                    lamp={false}
                    type="button"
                    className="self-start"
                    onClick={handleAnalyze}
                    disabled={isAnalyzing}
                >
                    {isAnalyzing ? 'Analyzing…' : 'Analyze Clip'}
                </Button>
                {analysisResult ? (
                    <p className="text-[11px] leading-[15px] text-text-tertiary tabular-nums">{analysisResult}</p>
                ) : null}
                {pitchResult ? (
                    <p className="text-[11px] leading-[15px] text-text-secondary tabular-nums">{pitchResult}</p>
                ) : null}
            </div>
        </InspectorFoldRow>
    );
};
