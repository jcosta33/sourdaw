import { generateMidiVariations } from '#/modules/AiGeneration/useCases';
import { notifyAiChange } from '#/modules/AiRuntime/useCases';
import {
    downloadModel,
    KOKORO_MODEL_ENTRY,
    getDdspPhraseId,
    isDdspInstrumentId,
    recordDdspPhraseSource,
    renderDdspInstrument,
    renderDiffSingerPhrase,
    renderKokoroTts,
} from '#/modules/BrowserAi/useCases';
import { midiStore, type MidiStoreState } from '#/modules/MIDI/stores';
import { DEFAULT_TEMPO_BPM, tempoMapStore } from '#/modules/Transport/stores';
import { secondsBetweenBeats } from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type Clip } from '../../../../models/TrackViewTypes';

import {
    getErrorMessage,
    getShortPreview,
    getSvsSeedVariant,
    getTtsSpeedVariant,
    getVariantLabel,
    parseSvsRenderResult,
    readTtsBaseSpeed,
    SVS_SEED_VARIANTS,
    TTS_SPEED_VARIANTS,
    type RenderResult,
} from './clipMidiAiModel';
import { type ClipMidiAiOwnership, type DdspLaunch } from './useClipMidiAiOwnership';
import { type ClipMidiAiPanelState } from './useClipMidiAiPanelState';

type ClipMidiAiActionContext = {
    clip: Clip;
    panel: ClipMidiAiPanelState;
    ownership: ClipMidiAiOwnership;
};

type MidiNote = MidiStoreState['notesByClipId'][string][number];

export type ClipMidiAiActions = {
    handleGenerateVariations: () => Promise<void>;
    handleDownloadKokoro: () => void;
    handleRenderDdsp: () => Promise<void>;
    handlePreviewVoice: () => Promise<void>;
    handleRenderSinging: () => Promise<void>;
};

const generateVariations = async (input: ClipMidiAiActionContext): Promise<void> => {
    const { clip, panel, ownership } = input;
    const { variationsLaunchRef, stillOwnsPanel } = ownership;
    panel.setIsGeneratingVariations(true);
    panel.setVariationTokenCount(0);
    variationsLaunchRef.current?.abort();
    const launch = new AbortController();
    variationsLaunchRef.current = launch;
    const { signal } = launch;
    const launchClipId = clip.id;
    try {
        const count = await generateMidiVariations(launchClipId, {
            onToken: (token) => {
                if (!stillOwnsPanel({ signal, launchClipId })) {
                    return;
                }
                panel.setVariationTokenCount((current) => current + token.length);
            },
        });
        if (!stillOwnsPanel({ signal, launchClipId })) {
            return;
        }
        notifyAiChange('MIDI variations generated', [
            `${String(count)} variation${count === 1 ? '' : 's'} created as alternative clips`,
        ]);
    } catch (error) {
        if (!stillOwnsPanel({ signal, launchClipId })) {
            return;
        }
        notifyUser(getErrorMessage(error, 'Variation generation failed'), 'error');
    } finally {
        if (stillOwnsPanel({ signal, launchClipId })) {
            panel.setIsGeneratingVariations(false);
        }
    }
};

const downloadKokoroModel = (): void => {
    void downloadModel({
        modelId: KOKORO_MODEL_ENTRY.id,
        family: KOKORO_MODEL_ENTRY.family,
        url: KOKORO_MODEL_ENTRY.url,
        sizeBytes: KOKORO_MODEL_ENTRY.sizeBytes,
        sha256: KOKORO_MODEL_ENTRY.sha256,
    });
};

const renderDdsp = async (input: ClipMidiAiActionContext): Promise<void> => {
    const { clip, panel, ownership } = input;
    const { ddspLaunchRef, stillOwnsDdspLaunch } = ownership;
    const instrument = panel.selectedDdspInstrument;
    if (!instrument) {
        notifyUser('Download a DDSP instrument in AI Model Manager first', 'error');
        return;
    }
    const instrumentId = instrument.id;
    if (!isDdspInstrumentId(instrumentId)) {
        notifyUser('The selected DDSP instrument is not admitted in this release', 'error');
        return;
    }
    if (panel.projectedDdspNotes.length === 0) {
        notifyUser('No MIDI notes in this clip to render', 'error');
        return;
    }
    panel.setIsRenderingDdsp(true);
    panel.setDdspResult(null);
    ddspLaunchRef.current?.controller.abort();
    const launch: DdspLaunch = {
        controller: new AbortController(),
        sourceFingerprint: panel.currentDdspSourceFingerprint,
    };
    ddspLaunchRef.current = launch;
    const launchClipId = clip.id;
    try {
        const result = await renderDdspInstrument({
            phraseId: getDdspPhraseId(clip.id),
            instrumentId,
            notes: panel.projectedDdspNotes,
            durationSec: panel.ddspDurationSec,
            signal: launch.controller.signal,
        });
        if (!stillOwnsDdspLaunch(launch, launchClipId)) {
            return;
        }
        panel.setDdspResult({
            audio: result.audio,
            sampleRate: result.sampleRate,
            label: 'DDSP',
            name: instrument.name,
        });
        recordDdspPhraseSource(clip.id, launch.sourceFingerprint);
        notifyAiChange('Instrument render complete', [`${instrument.name} rendered — drag it onto an audio track`]);
    } catch (error) {
        if (!stillOwnsDdspLaunch(launch, launchClipId) || (error instanceof Error && error.name === 'AbortError')) {
            return;
        }
        notifyUser(getErrorMessage(error, 'DDSP render failed'), 'error');
    } finally {
        if (ddspLaunchRef.current === launch) {
            ddspLaunchRef.current = null;
            panel.setIsRenderingDdsp(false);
        }
    }
};

const previewVoice = async (input: ClipMidiAiActionContext): Promise<void> => {
    const { clip, panel, ownership } = input;
    const { ttsLaunchRef, stillOwnsPanel } = ownership;
    if (!panel.ttsText.trim()) {
        notifyUser('Enter some text to preview', 'error');
        return;
    }
    if (panel.kokoroStatus !== 'ready') {
        notifyUser('Download the voice model first', 'error');
        return;
    }
    const targetDurationSec = secondsBetweenBeats(
        panel.tempoMapState.changes,
        clip.startBeat,
        clip.endBeat,
        panel.transportState.tempo
    );
    const baseSpeed = readTtsBaseSpeed(panel.ttsSpeed);
    if (baseSpeed === null) {
        notifyUser('Invalid speed value', 'error');
        return;
    }
    panel.setIsRenderingTts(true);
    panel.setTtsResults([]);
    ttsLaunchRef.current?.abort();
    const launch = new AbortController();
    ttsLaunchRef.current = launch;
    const { signal } = launch;
    const launchClipId = clip.id;
    try {
        const results: RenderResult[] = [];
        const textPreview = getShortPreview(panel.ttsText);
        for (let index = 0; index < TTS_SPEED_VARIANTS.length; index++) {
            const speed = baseSpeed * getTtsSpeedVariant(index);
            const result = await renderKokoroTts({
                phraseId: `${clip.id}-tts-${getVariantLabel(index)}`,
                text: panel.ttsText.trim(),
                speakerId: panel.ttsVoiceId,
                speed,
                targetDurationSec,
            });
            if (!stillOwnsPanel({ signal, launchClipId })) {
                return;
            }
            results.push({
                audio: result.audio,
                sampleRate: result.sampleRate,
                label: getVariantLabel(index),
                name: `${panel.ttsVoiceId} · ${textPreview}`,
            });
        }
        panel.setTtsResults(results);
        notifyAiChange('Vocal preview ready', ['3 alternatives rendered — drag one onto an audio track']);
    } catch (error) {
        if (!stillOwnsPanel({ signal, launchClipId })) {
            return;
        }
        notifyUser(getErrorMessage(error, 'TTS render failed'), 'error');
    } finally {
        if (stillOwnsPanel({ signal, launchClipId })) {
            panel.setIsRenderingTts(false);
        }
    }
};

const readMidiNotesForClip = (clipId: string): MidiNote[] => {
    const midiState = midiStore.value;
    return midiState?.notesByClipId[clipId] ?? [];
};

const readSingingVoiceName = (panel: ClipMidiAiPanelState, selectedVoicebankId: string): string =>
    panel.activeVoicebank?.name ?? selectedVoicebankId;

const readSingingLyrics = (panel: ClipMidiAiPanelState): string => panel.diffSingerLyrics.trim() || 'la la la';

const readSingingSecondsPerBeat = (): number => {
    const tempo = tempoMapStore.value?.changes[0]?.tempo ?? DEFAULT_TEMPO_BPM;
    return 60 / tempo;
};

const renderSinging = async (input: ClipMidiAiActionContext): Promise<void> => {
    const { clip, panel, ownership } = input;
    const { svsLaunchRef, stillOwnsPanel } = ownership;
    const notes = readMidiNotesForClip(clip.id);
    if (notes.length === 0) {
        notifyUser('No MIDI notes in this clip to render', 'error');
        return;
    }
    const selectedVoicebankId = panel.selectedVoicebankId;
    if (!selectedVoicebankId) {
        notifyUser('Select a voicebank first', 'error');
        return;
    }
    panel.setIsRenderingSvs(true);
    panel.setSvsResults([]);
    svsLaunchRef.current?.abort();
    const launch = new AbortController();
    svsLaunchRef.current = launch;
    const { signal } = launch;
    const launchClipId = clip.id;
    try {
        const voiceName = readSingingVoiceName(panel, selectedVoicebankId);
        const lyrics = readSingingLyrics(panel);
        const lyricsPreview = getShortPreview(lyrics);
        const secondsPerBeat = readSingingSecondsPerBeat();
        const timedNotes = notes.map((note) => ({
            pitch: note.pitch,
            velocity: note.velocity,
            startSec: note.startBeat * secondsPerBeat,
            durationSec: note.duration * secondsPerBeat,
        }));
        const results: RenderResult[] = [];
        for (let index = 0; index < SVS_SEED_VARIANTS.length; index++) {
            const rawResult: unknown = await renderDiffSingerPhrase({
                phraseId: `${clip.id}-svs-${getVariantLabel(index)}`,
                voicebankId: selectedVoicebankId,
                lyrics,
                notes: timedNotes,
                renderQuality: panel.svsRenderQuality,
                seed: getSvsSeedVariant(index),
            });
            if (!stillOwnsPanel({ signal, launchClipId })) {
                return;
            }
            const parsed = parseSvsRenderResult(rawResult);
            results.push({
                audio: parsed.audio,
                sampleRate: parsed.sampleRate,
                label: getVariantLabel(index),
                name: `${voiceName} · ${lyricsPreview}`,
            });
        }
        panel.setSvsResults(results);
        notifyAiChange('Singing render complete', ['3 alternatives rendered — drag one onto an audio track']);
    } catch (error) {
        if (!stillOwnsPanel({ signal, launchClipId })) {
            return;
        }
        notifyUser(getErrorMessage(error, 'Singing render failed'), 'error');
    } finally {
        if (stillOwnsPanel({ signal, launchClipId })) {
            panel.setIsRenderingSvs(false);
        }
    }
};

export const createClipMidiAiRenderActions = (input: ClipMidiAiActionContext): ClipMidiAiActions => ({
    handleGenerateVariations: () => generateVariations(input),
    handleDownloadKokoro: () => downloadKokoroModel(),
    handleRenderDdsp: () => renderDdsp(input),
    handlePreviewVoice: () => previewVoice(input),
    handleRenderSinging: () => renderSinging(input),
});
