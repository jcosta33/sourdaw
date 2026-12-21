import { type ReactElement, useEffect } from 'react';

import { Sparkles } from 'lucide-react';

import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { Stack } from '#/components/layout';

import { type Clip } from '../../../models/TrackViewTypes';

import { createClipMidiAiRenderActions } from './clipMidiAi/clipMidiAiActions';
import { ClipMidiAiInstrumentSection, ClipMidiAiVariationsSection } from './clipMidiAi/ClipMidiAiModelSections';
import { ClipMidiAiVocalsSection } from './clipMidiAi/ClipMidiAiVocalsSection';
import { useClipMidiAiOwnership } from './clipMidiAi/useClipMidiAiOwnership';
import { useClipMidiAiPanelState } from './clipMidiAi/useClipMidiAiPanelState';

type ClipMidiAiSectionProps = {
    clip: Clip;
};

export const ClipMidiAiSection = ({ clip }: ClipMidiAiSectionProps): ReactElement => {
    const panel = useClipMidiAiPanelState(clip);
    const ownership = useClipMidiAiOwnership({
        clipId: clip.id,
        currentDdspSourceFingerprint: panel.currentDdspSourceFingerprint,
        setDdspResult: panel.setDdspResult,
        setIsRenderingDdsp: panel.setIsRenderingDdsp,
    });
    const actions = createClipMidiAiRenderActions({ clip, panel, ownership });
    const renderedClipIdRef = ownership.renderedClipIdRef;
    if (renderedClipIdRef.current !== clip.id) {
        renderedClipIdRef.current = clip.id;
        panel.setTtsText('');
        panel.setDiffSingerLyrics('');
        panel.setTtsVoiceId('af_heart');
        panel.setTtsSpeed('1.0');
        panel.setVariationTokenCount(0);
        panel.setIsGeneratingVariations(false);
        panel.setIsRenderingTts(false);
        panel.setIsRenderingDdsp(false);
        panel.setIsRenderingSvs(false);
        panel.setDdspResult(null);
        panel.setTtsResults([]);
        panel.setSvsResults([]);
    }
    const { voicebanks, selectedVoicebankId, setSelectedVoicebankId } = panel;
    useEffect(() => {
        if (voicebanks.length === 0) {
            setSelectedVoicebankId('');
            return;
        }
        const isValid = voicebanks.some((value) => value.id === selectedVoicebankId);
        if (!isValid) {
            const firstVoicebank = voicebanks[0];
            if (firstVoicebank) {
                setSelectedVoicebankId(firstVoicebank.id);
            }
        }
    }, [voicebanks, selectedVoicebankId]);
    return (
        <section>
            <DawHeaderBand
                compact
                className="mb-2 rounded-sm"
                title="AI Actions"
                startSlot={<Sparkles className="size-3 text-[var(--color-accent-lavender)]" aria-hidden="true" />}
            />
            <Stack gap={2}>
                <ClipMidiAiVariationsSection panel={panel} actions={actions} />
                <ClipMidiAiInstrumentSection panel={panel} actions={actions} />
                <ClipMidiAiVocalsSection panel={panel} actions={actions} />
            </Stack>
        </section>
    );
};
