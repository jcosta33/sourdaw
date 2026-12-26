import { useId, useState } from 'react';

import { useStore } from '#/infra/store/useStore';
import { capabilityStore, modelRegistryStore } from '#/modules/BrowserAi/stores';
import { defaultGrooveTemplateState, grooveTemplateStore, midiStore } from '#/modules/MIDI/stores';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { secondsBetweenBeats } from '#/modules/Transport/useCases';

import { type Clip } from '../../../../models/TrackViewTypes';

import {
    EMPTY_MIDI_STATE,
    ddspSourceFingerprint,
    projectDdspNotesForGroove,
    type RenderQuality,
    type RenderResult,
} from './clipMidiAiModel';

const useClipMidiAiFields = () => {
    const fieldId = useId();
    const [isGeneratingVariations, setIsGeneratingVariations] = useState(false);
    const [variationTokenCount, setVariationTokenCount] = useState(0);
    const [isRenderingTts, setIsRenderingTts] = useState(false);
    const [isRenderingDdsp, setIsRenderingDdsp] = useState(false);
    const [ddspInstrumentId, setDdspInstrumentId] = useState('');
    const [ddspResult, setDdspResult] = useState<RenderResult | null>(null);
    const [svsRenderQuality, setSvsRenderQuality] = useState<RenderQuality>('standard');
    const [ttsText, setTtsText] = useState('');
    const [ttsVoiceId, setTtsVoiceId] = useState('af_heart');
    const [ttsSpeed, setTtsSpeed] = useState('1.0');
    const [selectedVoicebankId, setSelectedVoicebankId] = useState('');
    const [diffSingerLyrics, setDiffSingerLyrics] = useState('');
    const [isRenderingSvs, setIsRenderingSvs] = useState(false);
    const [vocalMode, setVocalMode] = useState<'spoken' | 'sung'>('spoken');
    const [ttsResults, setTtsResults] = useState<RenderResult[]>([]);
    const [svsResults, setSvsResults] = useState<RenderResult[]>([]);
    return {
        fieldId,
        isGeneratingVariations,
        setIsGeneratingVariations,
        variationTokenCount,
        setVariationTokenCount,
        isRenderingTts,
        setIsRenderingTts,
        isRenderingDdsp,
        setIsRenderingDdsp,
        ddspInstrumentId,
        setDdspInstrumentId,
        ddspResult,
        setDdspResult,
        svsRenderQuality,
        setSvsRenderQuality,
        ttsText,
        setTtsText,
        ttsVoiceId,
        setTtsVoiceId,
        ttsSpeed,
        setTtsSpeed,
        selectedVoicebankId,
        setSelectedVoicebankId,
        diffSingerLyrics,
        setDiffSingerLyrics,
        isRenderingSvs,
        setIsRenderingSvs,
        vocalMode,
        setVocalMode,
        ttsResults,
        setTtsResults,
        svsResults,
        setSvsResults,
    };
};

type ClipMidiAiFields = ReturnType<typeof useClipMidiAiFields>;

type CapabilitySnapshot = ReturnType<typeof capabilityStore.getSnapshot>;
type RegistrySnapshot = NonNullable<ReturnType<typeof modelRegistryStore.getSnapshot>>;
type DdspInstrument = RegistrySnapshot['ddspInstruments'][number];

const readIsUnsupported = (capState: CapabilitySnapshot): boolean =>
    capState?.phase === 'done' && capState.report.capability === 'unsupported-browser';

const readRegistryStatuses = (registry: RegistrySnapshot) => ({
    kokoroStatus: registry.kokoroModel?.status ?? 'not-downloaded',
    kokoroProgress: registry.kokoroModel?.downloadProgress ?? 0,
    vocoderStatus: registry.vocoder?.status ?? 'not-downloaded',
    vocoderProgress: registry.vocoder?.downloadProgress ?? 0,
});

const readReadyDdspInstruments = (registry: RegistrySnapshot): DdspInstrument[] =>
    registry.ddspInstruments.filter((instrument) => instrument.status === 'ready');

const readSelectedDdspInstrument = (
    readyDdspInstruments: DdspInstrument[],
    ddspInstrumentId: string
): DdspInstrument | undefined =>
    readyDdspInstruments.find((instrument) => instrument.id === ddspInstrumentId) ?? readyDdspInstruments[0];

const readResolvedDdspInstrumentId = (instrument: DdspInstrument | undefined): string => instrument?.id ?? '';

const useClipMidiAiDerived = (clip: Clip, fields: ClipMidiAiFields) => {
    const capState = useStore(capabilityStore, { phase: 'idle' });
    const registry = useStore(modelRegistryStore, {
        ddspInstruments: [],
        kokoroModel: null,
        diffSingerVoicebanks: [],
        vocoder: null,
        storageUsedBytes: 0,
    });
    const midiState = useStore(midiStore, EMPTY_MIDI_STATE);
    const grooveTemplateState = useStore(grooveTemplateStore, defaultGrooveTemplateState);
    const tempoMapState = useStore(tempoMapStore, { changes: [] });
    const transportState = useStore(transportStore, defaultTransportState);

    const isUnsupported = readIsUnsupported(capState);
    const registryStatuses = readRegistryStatuses(registry);
    const readyDdspInstruments = readReadyDdspInstruments(registry);
    const selectedDdspInstrument = readSelectedDdspInstrument(readyDdspInstruments, fields.ddspInstrumentId);
    const resolvedDdspInstrumentId = readResolvedDdspInstrumentId(selectedDdspInstrument);
    if (resolvedDdspInstrumentId !== fields.ddspInstrumentId) {
        fields.setDdspInstrumentId(resolvedDdspInstrumentId);
    }
    const ddspNotes = midiState.notesByClipId[clip.id] ?? [];
    const ddspDurationSec = secondsBetweenBeats(
        tempoMapState.changes,
        clip.startBeat,
        clip.endBeat,
        transportState.tempo
    );
    const projectedDdspNotes = projectDdspNotesForGroove({
        clip,
        defaultTempo: transportState.tempo,
        notes: ddspNotes,
        tempoChanges: tempoMapState.changes,
        grooveTemplateState,
    });
    const currentDdspSourceFingerprint = ddspSourceFingerprint({
        defaultTempo: transportState.tempo,
        durationSec: ddspDurationSec,
        instrument: selectedDdspInstrument,
        notes: projectedDdspNotes,
        projection: clip,
    });
    const voicebanks = registry.diffSingerVoicebanks;
    const activeVoicebank = voicebanks.find((value) => value.id === fields.selectedVoicebankId);
    return {
        isUnsupported,
        ...registryStatuses,
        readyDdspInstruments,
        selectedDdspInstrument,
        ddspDurationSec,
        projectedDdspNotes,
        currentDdspSourceFingerprint,
        voicebanks,
        activeVoicebank,
        tempoMapState,
        transportState,
    };
};

export const useClipMidiAiPanelState = (clip: Clip) => {
    const fields = useClipMidiAiFields();
    const derived = useClipMidiAiDerived(clip, fields);
    return { ...fields, ...derived };
};

export type ClipMidiAiPanelState = ReturnType<typeof useClipMidiAiPanelState>;
