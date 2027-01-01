import { useEffect } from 'react';

import { useStore } from '#/infra/store/useStore';
import { trackStore } from '#/modules/Arrangement/stores';
import {
    BACTERIA_LINEAR_CROSSOVER_REVISION_KEY,
    isCorrectedBacteriaLinearCrossoverRevision,
} from '#/utils/bacteriaParameterReplay';

import {
    type BacteriaConvolutionIr,
    type BacteriaModAssignment,
    type BacteriaRoutingMode,
} from '../../models/BacteriaPatch';
import {
    bacteriaStore,
    type BacteriaState,
    getBacteriaState,
    setBacteriaActiveBand,
    setBacteriaActiveModule,
} from '../../stores/bacteriaStore';
import { addBacteriaModAssignment } from '../../useCases/bacteriaParamBridge/addBacteriaModAssignment';
import { applyBacteriaMorphWithAudio } from '../../useCases/bacteriaParamBridge/applyBacteriaMorph';
import { captureBacteriaSnapshot } from '../../useCases/bacteriaParamBridge/captureBacteriaSnapshot';
import { chooseBacteriaBodyWithAudio } from '../../useCases/bacteriaParamBridge/chooseBacteriaBodyWithAudio';
import {
    type BacteriaChoice,
    chooseBacteriaValueWithAudio,
} from '../../useCases/bacteriaParamBridge/chooseBacteriaValueWithAudio';
import { createBacteriaCrossoverControl } from '../../useCases/bacteriaParamBridge/createBacteriaCrossoverControl';
import { drawBacteriaDriveCurveWithAudio } from '../../useCases/bacteriaParamBridge/drawBacteriaDriveCurveWithAudio';
import { removeBacteriaModAssignment } from '../../useCases/bacteriaParamBridge/removeBacteriaModAssignment';
import { resetBacteriaDriveCurveWithAudio } from '../../useCases/bacteriaParamBridge/resetBacteriaDriveCurveWithAudio';
import { setBacteriaBandParamWithAudio } from '../../useCases/bacteriaParamBridge/setBacteriaBandParamWithAudio';
import { setBacteriaParamWithAudio } from '../../useCases/bacteriaParamBridge/setBacteriaParamWithAudio';
import { hydrateBacteriaPatchFromProject } from '../../useCases/hydrateBacteriaPatchFromProject';
import { getModuleMeta, type NumericGlobalKey } from '../views/BacteriaPanelParts';

const defaultTrackState = { tracks: [], selectedTrackId: null, ghostClips: [] };

function useBacteriaPanelState(deviceId: string) {
    const allInstances = useStore(bacteriaStore, {});
    const state: BacteriaState = allInstances[deviceId] ?? getBacteriaState(deviceId);
    // Re-project the store slice from the device's persisted parameterValues on
    // mount and on every relevant project change, so commands, undo, and
    // collaborator writes that bypass this panel's setter still arrive.
    const trackState = useStore(trackStore, defaultTrackState);
    const projectDevice = trackState.tracks.flatMap((track) => track.devices).find((device) => device.id === deviceId);
    const projectParameterValues = projectDevice?.parameterValues;
    const projectDeviceState = projectDevice?.deviceState;

    useEffect(() => {
        hydrateBacteriaPatchFromProject(deviceId);
    }, [deviceId, projectParameterValues, projectDeviceState]);

    const correctedLinearCrossover = isCorrectedBacteriaLinearCrossoverRevision(
        projectParameterValues?.[BACTERIA_LINEAR_CROSSOVER_REVISION_KEY]
    );

    return { state, correctedLinearCrossover };
}

function createBacteriaPanelParamActions(deviceId: string, state: BacteriaState) {
    const setGlobalParam = (key: NumericGlobalKey, value: number): void => {
        setBacteriaParamWithAudio(deviceId, key, value);
    };

    // A drag calls the first as it moves, then one of the other two.
    const crossover = createBacteriaCrossoverControl(deviceId);
    const setCrossoverFreq = (index: number, frequency: number): void => {
        crossover.move(index, frequency);
    };
    const commitCrossoverFreq = (): void => {
        void crossover.commit();
    };
    const cancelCrossoverFreq = (): void => {
        crossover.cancel();
    };

    const choose = (choice: BacteriaChoice): void => {
        void chooseBacteriaValueWithAudio(deviceId, choice);
    };

    const chooseBody = (body: BacteriaConvolutionIr): void => {
        chooseBacteriaBodyWithAudio(deviceId, state.activeBand, body);
    };

    const setBandRoutingMode = (bandIndex: number, mode: BacteriaRoutingMode): void => {
        setBacteriaBandParamWithAudio(deviceId, bandIndex, 'routingMode', mode);
    };

    const drawDriveCurve = (curve: { x1: number; y1: number; x2: number; y2: number }): void => {
        drawBacteriaDriveCurveWithAudio(deviceId, state.activeBand, curve);
    };

    const resetDriveCurve = (): void => {
        resetBacteriaDriveCurveWithAudio(deviceId, state.activeBand);
    };

    return {
        drawDriveCurve,
        resetDriveCurve,
        setGlobalParam,
        setCrossoverFreq,
        commitCrossoverFreq,
        cancelCrossoverFreq,
        choose,
        chooseBody,
        setBandRoutingMode,
    };
}

function createBacteriaPanelDeviceActions(deviceId: string) {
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

    const addModAssignment = (assignment: BacteriaModAssignment): void => {
        void addBacteriaModAssignment(deviceId, assignment);
    };

    const removeModAssignment = (index: number): void => {
        void removeBacteriaModAssignment(deviceId, index);
    };

    return {
        setActiveBand,
        setActiveModule,
        applyMorph,
        captureSnapshot,
        addModAssignment,
        removeModAssignment,
    };
}

export function useBacteriaPanel(deviceId: string) {
    const { state, correctedLinearCrossover } = useBacteriaPanelState(deviceId);
    const paramActions = createBacteriaPanelParamActions(deviceId, state);
    const deviceActions = createBacteriaPanelDeviceActions(deviceId);
    const moduleMeta = getModuleMeta(state.activeModule);

    return {
        deviceId,
        state,
        correctedLinearCrossover,
        moduleMeta,
        ...paramActions,
        ...deviceActions,
    };
}

export type BacteriaPanelModel = ReturnType<typeof useBacteriaPanel>;
