import { useEffect, useId, useState } from 'react';

import { useStore } from '#/infra/store/useStore';
import { trackStore } from '#/modules/Arrangement/stores';
import { executeUserAppAction, generateGroupId } from '#/modules/Command/useCases';

import { chamberControlGate, chamberDecayEqGate } from '../../models/ProofChamberAlgorithmGating';
import {
    ALGORITHM_MAP,
    DEFAULT_PARAMS,
    PARAM_MAP,
    PROOF_CHAMBER_DECAY_EQ_BANDS,
    type ProofChamberAlgorithm,
    type ProofChamberEngineState,
    type SpaceType,
} from '../../models/ProofChamberState';
import { chamberStore } from '../../stores/chamberStore';
import { hydrateChamberDisclosureFromProject } from '../../useCases/proofChamber/hydrateChamberDisclosureFromProject';
import { hydrateChamberStateFromProject } from '../../useCases/proofChamber/hydrateChamberStateFromProject';
import { registerChamberInstance } from '../../useCases/proofChamber/registerChamberInstance';
import { updateChamberEngine } from '../../useCases/proofChamber/updateChamberEngine';
import { type DecayScreenContent } from '../components/decayScreenGeometry';

import {
    clampToRange,
    dampingRangeForAlgorithm,
    decayRangeForAlgorithm,
    defaultTrackState,
    type ChamberView,
} from './proofChamberPanelModel';
import { selectProofChamberSpace } from './selectProofChamberSpace';
import { useDutchOvenDecay, type MeasuredDecay } from './useDutchOvenDecay';

function useProofChamberPanelSource(deviceId: string) {
    const storeState = useStore(chamberStore, { activeInstanceId: null, instances: {} });
    const trackState = useStore(trackStore, defaultTrackState);
    const params = storeState.instances[deviceId]?.engineState ?? DEFAULT_PARAMS;
    const projectDevice = trackState.tracks.flatMap((track) => track.devices).find((device) => device.id === deviceId);
    const projectParameterValues = projectDevice?.parameterValues;
    const projectDeviceState = projectDevice?.deviceState;

    useEffect(() => {
        registerChamberInstance(deviceId);
    }, [deviceId]);

    useEffect(() => {
        hydrateChamberStateFromProject(deviceId);
    }, [deviceId, projectParameterValues]);
    useEffect(() => {
        hydrateChamberDisclosureFromProject(deviceId);
    }, [deviceId, projectDeviceState]);

    return { params, projectParameterValues };
}

function setChamberParam(
    deviceId: string,
    key: keyof ProofChamberEngineState,
    value: number | boolean,
    undoGroup?: ReturnType<typeof generateGroupId>
): void {
    updateChamberEngine(deviceId, (prev: ProofChamberEngineState) => ({ ...prev, [key]: value }));
    const rustKey = PARAM_MAP[key];
    if (!rustKey) {
        return;
    }
    let numericValue: number;
    if (typeof value === 'boolean') {
        numericValue = value ? 1 : 0;
    } else {
        numericValue = value;
    }
    const action = {
        type: 'setDeviceParameter',
        payload: { deviceId, paramId: rustKey, value: numericValue },
    } as const;
    if (undoGroup) {
        void executeUserAppAction(action, undoGroup);
    } else {
        void executeUserAppAction(action);
    }
}

/**
 * Select a reverb algorithm.
 *
 * ## Why this writes `algorithm` and nothing else
 *
 * The algorithm rebuild is owned by the engine's parameter cache: this
 * handler stays a single write, and that is correct rather than merely
 * unavoidable. See issue #8901 for the replay history this preserves.
 */
function selectProofChamberAlgorithm(deviceId: string, next: ProofChamberAlgorithm): void {
    updateChamberEngine(deviceId, (prev: ProofChamberEngineState) => ({ ...prev, algorithm: next }));

    void executeUserAppAction({
        type: 'setDeviceParameter',
        payload: { deviceId, paramId: 'algorithm', value: ALGORITHM_MAP[next] },
    });
}

/** What the large screen shows: Reverse and Freeze have no decay time to measure. */
function decayScreenContent(params: ProofChamberEngineState, measured: MeasuredDecay): DecayScreenContent {
    if (params.algorithm === 'reverse') {
        return { kind: 'reverse', seconds: 0.5 + 2.5 * params.size };
    }
    const freeze = chamberControlGate({ algorithm: params.algorithm, paramKey: 'freeze', controlLabel: 'Freeze' });
    return params.freeze && !freeze.isInert ? { kind: 'freeze' } : measured;
}

export function useProofChamberPanel(deviceId: string) {
    const source = useProofChamberPanelSource(deviceId);
    const params = source.params;
    const [view, setView] = useState<ChamberView>('reverb');
    const viewTabsId = useId();
    const viewPanelId = useId();
    const measured = useDutchOvenDecay(source.projectParameterValues);

    const decayRange = decayRangeForAlgorithm(params.algorithm);
    const dampingRange = dampingRangeForAlgorithm(params.algorithm);
    const effectiveDecay = clampToRange(params.decay, decayRange);
    const effectiveDamping = clampToRange(params.damping, dampingRange);

    const decayEqGate = chamberDecayEqGate({
        algorithm: params.algorithm,
        freeze: params.freeze,
        decay: effectiveDecay,
    });
    const decayEqBandValues = PROOF_CHAMBER_DECAY_EQ_BANDS.map((band) => params[band]);

    const setParam = (key: keyof ProofChamberEngineState, value: number | boolean): void =>
        setChamberParam(deviceId, key, value);
    const gateFor = (paramKey: keyof ProofChamberEngineState, controlLabel: string) =>
        chamberControlGate({ algorithm: params.algorithm, paramKey, controlLabel });
    const selectAlgorithm = (next: ProofChamberAlgorithm): void => selectProofChamberAlgorithm(deviceId, next);
    const selectSpace = (space: SpaceType): Promise<void> =>
        selectProofChamberSpace(deviceId, source.projectParameterValues, space);
    const changeDecayEqBand = (
        band: number,
        multiplier: number,
        undoGroup?: ReturnType<typeof generateGroupId>
    ): void => {
        const field = PROOF_CHAMBER_DECAY_EQ_BANDS[band];
        if (!decayEqGate.isInert && field !== undefined) {
            setChamberParam(deviceId, field, multiplier, undoGroup);
        }
    };
    const startDecayEqDrag = (band: number, label: string) => {
        const undoGroup = generateGroupId(`Set Decay EQ ${label}`);
        return (multiplier: number): void => changeDecayEqBand(band, multiplier, undoGroup);
    };

    return {
        params,
        tail: decayScreenContent(params, measured),
        view,
        setView,
        viewTabsId,
        viewPanelId,
        decayRange,
        dampingRange,
        effectiveDecay,
        effectiveDamping,
        decayEqGate,
        decayEqBandValues,
        setParam,
        gateFor,
        selectAlgorithm,
        selectSpace,
        changeDecayEqBand,
        startDecayEqDrag,
    };
}

export type ProofChamberPanelModel = ReturnType<typeof useProofChamberPanel>;
