import { useState } from 'react';

import { useStore } from '#/infra/store/useStore';
import {
    clipSelectionStore,
    defaultClipSelectionState,
    defaultSoloModeState,
    defaultTrackState,
    soloModeStore,
    trackStore,
} from '#/modules/Arrangement/stores';
import { automationStore } from '#/modules/Automation/stores';
import { defaultMidiStoreState, midiStore } from '#/modules/MIDI/stores';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';

import { type DeliverySettings } from '../../models/DeliveryTarget';
import {
    type ExportDither,
    type ExportFormat,
    type ExportNormalization,
    type ExportSettings,
    type Mp3BitRate,
} from '../../models/ExportSettings';
import { applyDeliveryPreset } from '../../useCases/applyDeliveryPreset';
import { getDeliveryPresets } from '../../useCases/getDeliveryPresets';
import { saveExportSettings } from '../../useCases/saveExportSettings';

import {
    DEFAULT_EXPORT_TAIL_SECONDS,
    type DeliveryDraft,
    type ExportMode,
    type ExportRange,
    type PodcastMetadata,
    createInitialDeliveryDraft,
    createPresetDeliveryDraft,
    readExportAudioContext,
    toggleExportFormat,
    withCeilingDbTp,
    withChannelsSetting,
    withExportBitDepth,
    withTargetLufs,
} from './exportDialogDraft';
import { createExportDialogViewData } from './exportDialogViewData';
import { useDetectedTail } from './useDetectedTail';

const deliveryPresets = getDeliveryPresets();
// One object, so that an empty store does not look like changed automation on every render.
const emptyAutomation = { lanes: [] };

const useExportDialogDraftState = (defaults: ExportSettings) => {
    const [mode, setMode] = useState<ExportMode>('mixdown');
    const [includeWavLoudnessReports, setIncludeWavLoudnessReports] = useState(false);
    const [range, setRange] = useState<ExportRange>('project');
    const [tailSeconds, setTailSeconds] = useState(DEFAULT_EXPORT_TAIL_SECONDS);
    const [autoTail, setAutoTail] = useState(true);
    const [renderTargetTrackId, setRenderTargetTrackId] = useState<string>('new');
    const [customDraft, setCustomDraft] = useState<DeliveryDraft>(() => createInitialDeliveryDraft(defaults));
    const [targetDrafts, setTargetDrafts] = useState<Record<string, DeliveryDraft>>({});
    const [selectedTargetIds, setSelectedTargetIds] = useState<string[]>([]);
    const [deliveryPreset, setDeliveryPreset] = useState('custom');
    const [podcastMetadata, setPodcastMetadata] = useState<PodcastMetadata>({
        title: '',
        artist: '',
        description: '',
    });
    return {
        mode,
        setMode,
        includeWavLoudnessReports,
        setIncludeWavLoudnessReports,
        range,
        setRange,
        tailSeconds,
        setTailSeconds,
        autoTail,
        setAutoTail,
        renderTargetTrackId,
        setRenderTargetTrackId,
        customDraft,
        setCustomDraft,
        targetDrafts,
        setTargetDrafts,
        selectedTargetIds,
        setSelectedTargetIds,
        deliveryPreset,
        setDeliveryPreset,
        podcastMetadata,
        setPodcastMetadata,
    };
};

type DraftState = ReturnType<typeof useExportDialogDraftState>;

const deriveExportDialogDraftSettings = (state: DraftState) => {
    const activeTargetId = state.mode === 'render-to-clip' ? 'custom' : state.deliveryPreset;
    const activeDraft =
        activeTargetId === 'custom' ? state.customDraft : (state.targetDrafts[activeTargetId] ?? state.customDraft);
    const { bitDepth, mp3BitRate, normalization, targetLufs, channels, ceilingDbTp } = activeDraft.settings;
    const formats = new Set(activeDraft.settings.formats);
    const dither = activeDraft.dither;
    const sourceRate = readExportAudioContext()?.sampleRate;
    const sampleRate = activeDraft.settings.sampleRate === 'source' ? sourceRate : activeDraft.settings.sampleRate;
    const activeFactory = deliveryPresets.find((preset) => preset.id === activeTargetId);
    return {
        activeTargetId,
        activeDraft,
        bitDepth,
        mp3BitRate,
        normalization,
        targetLufs,
        channels,
        ceilingDbTp,
        formats,
        dither,
        sampleRate,
        activeFactory,
    };
};

type DraftSettings = ReturnType<typeof deriveExportDialogDraftSettings>;
type DraftModel = DraftState & DraftSettings & { deliveryPresets: ReturnType<typeof getDeliveryPresets> };

type UpdateDraft = (settings: DeliverySettings, nextDither?: ExportDither) => void;

const createDraftUpdater = (model: DraftModel) => {
    const updateDraft: UpdateDraft = (settings: DeliverySettings, nextDither = model.dither) => {
        const draft = { settings, dither: nextDither };
        if (model.activeTargetId !== 'custom') {
            model.setTargetDrafts((current) => ({ ...current, [model.activeTargetId]: draft }));
            return;
        }
        model.setCustomDraft(draft);
        if (typeof settings.sampleRate === 'number') {
            saveExportSettings({
                ...settings,
                formats: [...settings.formats],
                sampleRate: settings.sampleRate,
                dither: nextDither,
            });
        }
    };
    return { updateDraft };
};

const createDraftSettingsActions = (model: DraftModel, updateDraft: UpdateDraft) => {
    const toggleFormat = (format: ExportFormat): void =>
        updateDraft(toggleExportFormat(model.activeDraft.settings, format));
    const updateSampleRate = (rate: number): void => updateDraft({ ...model.activeDraft.settings, sampleRate: rate });
    const updateBitDepth = (depth: number): void => {
        const next = withExportBitDepth(model.activeDraft.settings, depth);
        if (next) {
            updateDraft(next);
        }
    };
    const updateMp3BitRate = (rate: Mp3BitRate): void =>
        updateDraft({ ...model.activeDraft.settings, mp3BitRate: rate });
    const updateDither = (value: ExportDither): void => updateDraft(model.activeDraft.settings, value);
    const updateNormalization = (value: ExportNormalization): void =>
        updateDraft({ ...model.activeDraft.settings, normalization: value });
    const updateTargetLufs = (value: number): void => {
        const next = withTargetLufs(model.activeDraft.settings, value);
        if (next) {
            updateDraft(next);
        }
    };
    const updateCeilingDbTp = (value: number): void => {
        const next = withCeilingDbTp(model.activeDraft.settings, value);
        if (next) {
            updateDraft(next);
        }
    };
    const updateChannels = (value: string): void => updateDraft(withChannelsSetting(model.activeDraft.settings, value));
    return {
        toggleFormat,
        updateSampleRate,
        updateBitDepth,
        updateMp3BitRate,
        updateDither,
        updateNormalization,
        updateTargetLufs,
        updateCeilingDbTp,
        updateChannels,
    };
};

const createDraftDeliveryActions = (model: DraftModel, updateDraft: UpdateDraft) => {
    const selectDeliveryPreset = (id: string): void => {
        if (id === 'custom') {
            model.setDeliveryPreset(id);
            model.setSelectedTargetIds([]);
            return;
        }
        const preset = deliveryPresets.find((candidate) => candidate.id === id);
        if (!preset) {
            return;
        }
        model.setTargetDrafts((current) => ({
            ...current,
            [id]: current[id] ?? createPresetDeliveryDraft(preset, model.customDraft.dither),
        }));
        model.setSelectedTargetIds((current) => (current.includes(id) ? current : [...current, id]));
        model.setDeliveryPreset(id);
    };
    const toggleDeliveryTarget = (id: string): void => {
        if (!model.selectedTargetIds.includes(id)) {
            selectDeliveryPreset(id);
            return;
        }
        const remaining = model.selectedTargetIds.filter((selected) => selected !== id);
        model.setSelectedTargetIds(remaining);
        if (model.deliveryPreset === id) {
            model.setDeliveryPreset(remaining[0] ?? 'custom');
        }
    };
    const resetDeliveryTarget = (): void => {
        if (model.activeFactory) {
            updateDraft(applyDeliveryPreset({ preset: model.activeFactory, reset: true }));
        }
    };
    return { selectDeliveryPreset, toggleDeliveryTarget, resetDeliveryTarget };
};

/**
 * The dialog keeps its choice while closed, so a loop or selection chosen earlier can be gone by now. The whole
 * project is chosen then, and the earlier choice returns with its range.
 */
const resolveOfferedRange = (
    chosen: ExportRange,
    offered: { loopAvailable: boolean; marqueeAvailable: boolean }
): ExportRange => {
    if (chosen === 'loop' && !offered.loopAvailable) {
        return 'project';
    }
    if (chosen === 'marquee' && !offered.marqueeAvailable) {
        return 'project';
    }
    return chosen;
};

export const useExportDialogDraft = (defaults: ExportSettings, open: boolean) => {
    const transport = useStore(transportStore, defaultTransportState);
    const clipSelection = useStore(clipSelectionStore, defaultClipSelectionState);
    const tracksState = useStore(trackStore, defaultTrackState);
    const soloModeState = useStore(soloModeStore, defaultSoloModeState);
    const automation = useStore(automationStore, emptyAutomation);
    const midi = useStore(midiStore, defaultMidiStoreState);
    const state = useExportDialogDraftState(defaults);
    const settings = deriveExportDialogDraftSettings(state);
    const model: DraftModel = { ...state, ...settings, deliveryPresets };
    const { updateDraft } = createDraftUpdater(model);
    const settingsActions = createDraftSettingsActions(model, updateDraft);
    const deliveryActions = createDraftDeliveryActions(model, updateDraft);
    const view = createExportDialogViewData({
        transport,
        clipSelection,
        tracksState,
        soloModeState,
        automation,
        midi,
        mode: state.mode,
    });
    const range = resolveOfferedRange(state.range, view);
    const detectedTail = useDetectedTail({
        enabled: state.autoTail,
        live: open,
        honorMuted: state.mode !== 'stems',
        tracks: view.tracks,
        soloMode: view.soloMode,
        automationLanes: view.automationLanes,
    });
    return { ...model, range, updateDraft, ...settingsActions, ...deliveryActions, view, detectedTail };
};

export type ExportDialogDraftModel = ReturnType<typeof useExportDialogDraft>;
