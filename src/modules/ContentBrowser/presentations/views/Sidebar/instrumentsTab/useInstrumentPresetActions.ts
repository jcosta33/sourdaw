import { useState } from 'react';

import { logger } from '#/infra/logger/appLogger';
import { findWithheldDeviceType } from '#/infra/release/deviceReleaseAdmission';
import { compileLoadPresetActions, deleteUserPreset, saveCurrentAsPreset } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { compileToasterTrackStackActions } from '#/modules/Toaster/useCases';
import { confirmUser } from '#/utils/Notification/confirmUser';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type SoundPresetView as SoundPreset, type SoundPresetCategory } from '../../../../models/SoundPresetViewTypes';
import { executePresetLoad } from '../../../../useCases/executePresetLoad';
import { type PreviewHandle } from '../../../hooks/usePreviewAudio';
import { type SidebarPanelActions } from '../SidebarTypes';

import { type PremiumInstrumentId } from './catalog';
import { useFocusAfterPresetDeletion } from './presetRowFocus';

export type SelectedInstrumentTrack = {
    id: string;
    name: string;
    kind: string;
    devices: { type: string; name: string; parameterValues: Record<string, number> }[];
};

export type InstrumentPresetActions = {
    handlePresetClick: (preset: SoundPreset) => void;
    savePreset: (name: string, category: SoundPresetCategory) => boolean;
    saveForm: SavePresetFormControls;
    /** Asks first; `neighbourId` is the row that takes focus once the preset is gone. */
    requestPresetDeletion: (preset: SoundPreset, neighbourId: string | null) => void;
    addBlankMidiTrack: () => void;
    addPremiumInstrument: Record<PremiumInstrumentId, () => void>;
    userPresetsVersion: number;
};

export type SavePresetFormControls = {
    show: boolean;
    name: string;
    category: SoundPresetCategory;
    open: () => void;
    cancel: () => void;
    setName: (name: string) => void;
    setCategory: (category: SoundPresetCategory) => void;
    submit: () => void;
};

function useSavePresetFormState(savePreset: InstrumentPresetActions['savePreset']): SavePresetFormControls {
    const [show, setShow] = useState(false);
    const [name, setName] = useState('');
    const [category, setCategory] = useState<SoundPresetCategory>('synth');
    const open = (): void => {
        setShow(true);
    };
    const cancel = (): void => {
        setShow(false);
        setName('');
    };
    const submit = (): void => {
        if (!savePreset(name, category)) {
            return;
        }
        setName('');
        setShow(false);
    };
    return { show, name, category, open, cancel, setName, setCategory, submit };
}

async function executeCatalogPreset(presetId: string, trackId?: string, devices: SoundPreset['devices'] = []) {
    const planInput: { presetId: string; trackId?: string } = { presetId };
    if (trackId) {
        planInput.trackId = trackId;
    }
    const plan = compileLoadPresetActions(planInput);
    if (!plan) {
        const withheldDevice = findWithheldDeviceType(devices);
        if (withheldDevice) {
            notifyUser(
                `Preset contains withheld device "${withheldDevice}" and cannot be loaded in this build.`,
                'error'
            );
        } else {
            notifyUser('Preset cannot be applied to the current track.', 'error');
        }
        return null;
    }
    try {
        await executePresetLoad(plan);
        return plan;
    } catch (error) {
        // The toast names the outcome; the durable log keeps the reason the
        // load was refused diagnosable.
        logger.warn('executePresetLoad failed for instrument preset:', error);
        notifyUser('Preset project changes require runtime retry or repair.', 'error');
        return null;
    }
}

type PresetClickInput = {
    preset: SoundPreset;
    selectedTrackId: string | null;
    selectedTrack: SelectedInstrumentTrack | null;
};

function clickInstrumentPreset({ preset, selectedTrackId, selectedTrack }: PresetClickInput): void {
    // Load onto the selected track if it's a compatible kind, else create new
    const trackKindMatches =
        selectedTrack?.kind === preset.trackKind ||
        (preset.trackKind === 'midi' && selectedTrack?.kind === 'midi') ||
        (preset.trackKind === 'audio' && selectedTrack?.kind === 'audio');
    if (selectedTrackId && trackKindMatches) {
        void executeCatalogPreset(preset.id, selectedTrackId, preset.devices);
        return;
    }
    void executeCatalogPreset(preset.id, undefined, preset.devices);
}

async function addCatalogInstrument(presetId: string, showPanel: (deviceId: string | null) => void): Promise<void> {
    const plan = await executeCatalogPreset(presetId);
    showPanel(plan?.deviceIds[0] ?? null);
}

async function addGrandBouleTrack(panelActions?: SidebarPanelActions): Promise<void> {
    const plan = await executeCatalogPreset('grand-boule-default');
    panelActions?.showGrandBoule(plan?.deviceIds[0] ?? null);
}

async function addToasterTrack(panelActions?: SidebarPanelActions): Promise<void> {
    const plan = compileToasterTrackStackActions();
    if (!plan) {
        notifyUser('Toaster Kit cannot be created in the current project.', 'error');
        return;
    }
    try {
        await executePresetLoad(plan);
        panelActions?.showToaster(plan.deviceIds[0] ?? null);
    } catch {
        notifyUser('Toaster Kit project changes require runtime retry or repair.', 'error');
    }
}

function addBlankMidiTrack(): void {
    void executeUserAppAction({ type: 'addTrack', payload: { kind: 'midi' } });
}

type SaveCurrentTrackPresetInput = {
    selectedTrack: SelectedInstrumentTrack | null;
    name: string;
    category: SoundPresetCategory;
};

function saveCurrentTrackAsPreset({ selectedTrack, name, category }: SaveCurrentTrackPresetInput): boolean {
    if (!selectedTrack || !name.trim()) {
        return false;
    }
    const savedPreset = saveCurrentAsPreset({
        name: name.trim(),
        category,
        trackKind: selectedTrack.kind === 'midi' ? 'midi' : 'audio',
        devices: selectedTrack.devices.map((data) => ({
            type: data.type,
            name: data.name,
            parameterValues: data.parameterValues,
        })),
    });
    return savedPreset !== null;
}

function buildPremiumInstrumentActions(panelActions?: SidebarPanelActions): Record<PremiumInstrumentId, () => void> {
    return {
        fermenter: () => {
            void addCatalogInstrument('fermenter-default', (deviceId) => panelActions?.showFermenter(deviceId));
        },
        toaster: () => {
            void addToasterTrack(panelActions);
        },
        levain: () => {
            void addCatalogInstrument('levain-default', (deviceId) => panelActions?.showLevain(deviceId));
        },
        crumbs: () => {
            void addCatalogInstrument('sampler-default', (deviceId) => panelActions?.showCrumbs(deviceId));
        },
        'grand-boule': () => {
            void addGrandBouleTrack(panelActions);
        },
    };
}

type UseInstrumentPresetActionsInput = {
    selectedTrackId: string | null;
    selectedTrack: SelectedInstrumentTrack | null;
    panelActions?: SidebarPanelActions;
    preview: PreviewHandle;
};

export function useInstrumentPresetActions({
    selectedTrackId,
    selectedTrack,
    panelActions,
    preview,
}: UseInstrumentPresetActionsInput): InstrumentPresetActions {
    const [userPresetsVersion, setUserPresetsVersion] = useState(0);
    const bumpUserPresetsVersion = (): void => {
        setUserPresetsVersion((value) => value + 1);
    };
    const focusAfterDeletion = useFocusAfterPresetDeletion();
    const requestPresetDeletion = async (preset: SoundPreset, neighbourId: string | null): Promise<void> => {
        const confirmed = await confirmUser({
            title: `Delete "${preset.name}"?`,
            message: 'The saved preset is removed from My Presets. This cannot be undone.',
            confirmLabel: 'Delete',
            variant: 'danger',
        });
        if (!confirmed) {
            return;
        }
        // The row's Stop control goes with the row, so its sound has to end here.
        if (preview.playingId === preset.id) {
            preview.stop();
        }
        deleteUserPreset(preset.id);
        bumpUserPresetsVersion();
        focusAfterDeletion(neighbourId);
    };
    const savePreset = (name: string, category: SoundPresetCategory): boolean => {
        const saved = saveCurrentTrackAsPreset({ selectedTrack, name, category });
        if (!saved) {
            return false;
        }
        bumpUserPresetsVersion();
        return true;
    };
    const addPremiumInstrument = buildPremiumInstrumentActions(panelActions);
    const saveForm = useSavePresetFormState(savePreset);
    return {
        handlePresetClick: (preset) => {
            clickInstrumentPreset({ preset, selectedTrackId, selectedTrack });
        },
        savePreset,
        saveForm,
        requestPresetDeletion: (preset, neighbourId) => {
            void requestPresetDeletion(preset, neighbourId);
        },
        addBlankMidiTrack,
        addPremiumInstrument,
        userPresetsVersion,
    };
}
