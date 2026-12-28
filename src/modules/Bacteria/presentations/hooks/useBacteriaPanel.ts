import { type KeyboardEvent, useEffect, useId, useRef, useState, useTransition } from 'react';

import { useStore } from '#/infra/store/useStore';
import { trackStore } from '#/modules/Arrangement/stores';

import {
    type BacteriaConvolutionIr,
    type BacteriaModAssignment,
    type BacteriaPatch,
    type BacteriaRoutingMode,
} from '../../models/BacteriaPatch';
import {
    bacteriaStore,
    type BacteriaState,
    getBacteriaState,
    setBacteriaActiveBand,
    setBacteriaActiveModule,
} from '../../stores/bacteriaStore';
import { applyBacteriaMorphWithAudio } from '../../useCases/bacteriaParamBridge/applyBacteriaMorph';
import { captureBacteriaSnapshot } from '../../useCases/bacteriaParamBridge/captureBacteriaSnapshot';
import { chooseBacteriaBodyWithAudio } from '../../useCases/bacteriaParamBridge/chooseBacteriaBodyWithAudio';
import { selectBacteriaFactoryPreset } from '../../useCases/bacteriaParamBridge/selectBacteriaFactoryPreset';
import { setBacteriaBandParamWithAudio } from '../../useCases/bacteriaParamBridge/setBacteriaBandParamWithAudio';
import { setBacteriaModAssignmentsWithAudio } from '../../useCases/bacteriaParamBridge/setBacteriaModAssignmentsWithAudio';
import { setBacteriaParamWithAudio } from '../../useCases/bacteriaParamBridge/setBacteriaParamWithAudio';
import { hydrateBacteriaPatchFromProject } from '../../useCases/hydrateBacteriaPatchFromProject';
import {
    type BacteriaBand,
    getModuleMeta,
    isBandBooleanKey,
    type NumericBandKey,
    type NumericGlobalKey,
    type Task,
} from '../views/BacteriaPanelParts';

const defaultTrackState = { tracks: [], selectedTrackId: null, ghostClips: [] };

const CROSSOVER_FREQ_KEYS = [
    'crossoverFreq1',
    'crossoverFreq2',
    'crossoverFreq3',
    'crossoverFreq4',
    'crossoverFreq5',
] as const satisfies ReadonlyArray<NumericGlobalKey>;

function useBacteriaPanelState(deviceId: string): BacteriaState {
    const allInstances = useStore(bacteriaStore, {});
    const state: BacteriaState = allInstances[deviceId] ?? getBacteriaState(deviceId);
    // Project hydration follows the Fermenter/Gluten pattern (#3673): the store
    // slice is re-projected from the device's persisted parameterValues on
    // mount and on every relevant project change, so commands, undo, and
    // collaborator writes that bypass this panel's setter still arrive.
    const trackState = useStore(trackStore, defaultTrackState);
    const projectDevice = trackState.tracks.flatMap((track) => track.devices).find((device) => device.id === deviceId);
    const projectParameterValues = projectDevice?.parameterValues;
    const projectDeviceState = projectDevice?.deviceState;

    useEffect(() => {
        hydrateBacteriaPatchFromProject(deviceId);
    }, [deviceId, projectParameterValues, projectDeviceState]);

    return state;
}

function useBacteriaPanelUi() {
    const [presetQuery, setPresetQuery] = useState('');
    const [presetCategory, setPresetCategory] = useState('All');
    const [, startFilterTransition] = useTransition();
    const instanceId = useId();
    const pickerId = `${instanceId}-picker`;
    const [task, setTask] = useState<Task>('Morph');
    const [pickerOpen, setPickerOpen] = useState(false);
    const searchRef = useRef<HTMLInputElement>(null);

    const setSearchInput = (element: HTMLInputElement | null): void => {
        searchRef.current = element;
    };

    const closePicker = (): void => {
        searchRef.current?.focus();
        setPresetQuery('');
        setPresetCategory('All');
        setPickerOpen(false);
    };

    const openPicker = (): void => {
        setPickerOpen(true);
    };

    const changePresetQuery = (value: string): void => {
        setPickerOpen(true);
        setPresetQuery(value);
    };

    const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
        if (event.key !== 'Escape' || !pickerOpen) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        setPresetQuery('');
        setPresetCategory('All');
        setPickerOpen(false);
    };

    const handlePresetRailKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
        if (event.key !== 'Escape') {
            return;
        }
        event.stopPropagation();
        closePicker();
    };

    const selectTask = (entry: Task): void => {
        setTask(entry);
        setPresetQuery('');
        setPresetCategory('All');
        setPickerOpen(false);
    };

    const changePresetCategory = (value: string): void => {
        startFilterTransition(() => setPresetCategory(value));
    };

    return {
        presetQuery,
        presetCategory,
        task,
        pickerOpen,
        instanceId,
        pickerId,
        setSearchInput,
        closePicker,
        openPicker,
        changePresetQuery,
        handleSearchKeyDown,
        handlePresetRailKeyDown,
        selectTask,
        changePresetCategory,
    };
}

function createBacteriaPanelParamActions(deviceId: string, state: BacteriaState) {
    const setGlobalParam = (key: NumericGlobalKey, value: number): void => {
        setBacteriaParamWithAudio(deviceId, key, value);
    };

    const setParam = <TKey extends keyof BacteriaPatch>(key: TKey, value: BacteriaPatch[TKey]): void => {
        setBacteriaParamWithAudio(deviceId, key, value);
    };

    const setCrossoverFreq = (index: number, frequency: number): void => {
        const key = CROSSOVER_FREQ_KEYS[index];
        if (key === undefined) {
            return;
        }
        setGlobalParam(key, frequency);
    };

    const setBandParam = <TKey extends keyof BacteriaBand>(key: TKey, value: BacteriaBand[TKey]): void => {
        setBacteriaBandParamWithAudio(deviceId, state.activeBand, key, value);
    };

    /**
     * Route a BandStrip param change to the typed band write. BandStrip's contract
     * is `(key: string, value: number)` — it encodes the boolean solo/mute fields
     * as 0/1 — so this boundary decodes those back to `boolean` and forwards the
     * rest as numeric. Each branch hands a value whose type matches the field, so
     * no unsound value cast is needed.
     */
    const setBandParamFromStrip = (bandIndex: number, key: string, value: number): void => {
        const bandKey = key as keyof BacteriaBand;
        if (isBandBooleanKey(bandKey)) {
            setBacteriaBandParamWithAudio(deviceId, bandIndex, bandKey, value !== 0);
            return;
        }
        setBacteriaBandParamWithAudio(deviceId, bandIndex, bandKey as NumericBandKey, value);
    };

    const chooseBody = (body: BacteriaConvolutionIr): void => {
        chooseBacteriaBodyWithAudio(deviceId, state.activeBand, body);
    };

    const setBandRoutingMode = (bandIndex: number, mode: BacteriaRoutingMode): void => {
        setBacteriaBandParamWithAudio(deviceId, bandIndex, 'routingMode', mode);
    };

    return {
        setGlobalParam,
        setParam,
        setCrossoverFreq,
        setBandParam,
        setBandParamFromStrip,
        chooseBody,
        setBandRoutingMode,
    };
}

function createBacteriaPanelDeviceActions(deviceId: string, state: BacteriaState, closePicker: () => void) {
    const setActiveBand = (index: number): void => {
        setBacteriaActiveBand(deviceId, index);
    };

    const setActiveModule = (moduleId: string): void => {
        setBacteriaActiveModule(deviceId, moduleId);
    };

    const applyMorph = (x: number, y: number): void => {
        applyBacteriaMorphWithAudio(deviceId, x, y);
    };

    const captureSnapshot = (cornerIndex: number): void => {
        captureBacteriaSnapshot(deviceId, cornerIndex);
    };

    const selectPreset = (presetId: string): void => {
        void selectBacteriaFactoryPreset(deviceId, presetId);
        closePicker();
    };

    const addModAssignment = (assignment: BacteriaModAssignment): void => {
        setBacteriaModAssignmentsWithAudio(deviceId, [...state.patch.modAssignments, assignment]);
    };

    const removeModAssignment = (index: number): void => {
        setBacteriaModAssignmentsWithAudio(
            deviceId,
            state.patch.modAssignments.filter((_, current) => current !== index)
        );
    };

    return {
        setActiveBand,
        setActiveModule,
        applyMorph,
        captureSnapshot,
        selectPreset,
        addModAssignment,
        removeModAssignment,
    };
}

export function useBacteriaPanel(deviceId: string) {
    const state = useBacteriaPanelState(deviceId);
    const ui = useBacteriaPanelUi();
    const paramActions = createBacteriaPanelParamActions(deviceId, state);
    const deviceActions = createBacteriaPanelDeviceActions(deviceId, state, ui.closePicker);
    const moduleMeta = getModuleMeta(state.activeModule);

    return {
        deviceId,
        state,
        moduleMeta,
        ...ui,
        ...paramActions,
        ...deviceActions,
    };
}

export type BacteriaPanelModel = ReturnType<typeof useBacteriaPanel>;
