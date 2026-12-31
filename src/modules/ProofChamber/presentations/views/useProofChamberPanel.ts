import { useEffect, useId, useState } from 'react';

import { useStore } from '#/infra/store/useStore';
import { trackStore } from '#/modules/Arrangement/stores';
import { executeUserAppAction } from '#/modules/Command/useCases';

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

import {
    clampToRange,
    dampingRangeForAlgorithm,
    decayRangeForAlgorithm,
    defaultTrackState,
    type ChamberSection,
    type ChamberView,
} from './proofChamberPanelModel';
import { selectProofChamberSpace } from './selectProofChamberSpace';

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

function setChamberParam(deviceId: string, key: keyof ProofChamberEngineState, value: number | boolean): void {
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
    void executeUserAppAction({
        type: 'setDeviceParameter',
        payload: { deviceId, paramId: rustKey, value: numericValue },
    });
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

function changeProofChamberDecayEqBand(
    deviceId: string,
    decayEqGate: ReturnType<typeof chamberDecayEqGate>,
    band: number,
    multiplier: number
): void {
    if (decayEqGate.isInert) {
        return;
    }
    const field = PROOF_CHAMBER_DECAY_EQ_BANDS[band];
    if (field !== undefined) {
        setChamberParam(deviceId, field, multiplier);
    }
}

export function useProofChamberPanel(deviceId: string) {
    const source = useProofChamberPanelSource(deviceId);
    const params = source.params;
    const [view, setView] = useState<ChamberView>('reverb');
    const viewTabsId = useId();
    const viewPanelId = useId();
    const [section, setSection] = useState<ChamberSection>('Tone');
    const sectionId = useId();
    const eqExplanationId = useId();

    const decayRange = decayRangeForAlgorithm(params.algorithm);
    const dampingRange = dampingRangeForAlgorithm(params.algorithm);
    const effectiveDecay = clampToRange(params.decay, decayRange);
    const effectiveDamping = clampToRange(params.damping, dampingRange);

    const decayEqGate = chamberDecayEqGate({
        algorithm: params.algorithm,
        freeze: params.freeze,
        decay: effectiveDecay,
    });
    const decayEqVisible = section === 'Decay EQ';
    const decayEqBandValues = PROOF_CHAMBER_DECAY_EQ_BANDS.map((band) => params[band]);
    const shimmerGate = chamberControlGate({
        algorithm: params.algorithm,
        paramKey: 'shimmer',
        controlLabel: 'Shimmer',
    });

    const setParam = (key: keyof ProofChamberEngineState, value: number | boolean): void =>
        setChamberParam(deviceId, key, value);
    const gateFor = (paramKey: keyof ProofChamberEngineState, controlLabel: string) =>
        chamberControlGate({ algorithm: params.algorithm, paramKey, controlLabel });
    const selectAlgorithm = (next: ProofChamberAlgorithm): void => selectProofChamberAlgorithm(deviceId, next);
    const selectSpace = (space: SpaceType): Promise<void> =>
        selectProofChamberSpace(deviceId, source.projectParameterValues, space);
    const changeDecayEqBand = (band: number, multiplier: number): void =>
        changeProofChamberDecayEqBand(deviceId, decayEqGate, band, multiplier);

    return {
        params,
        view,
        setView,
        viewTabsId,
        viewPanelId,
        section,
        setSection,
        sectionId,
        eqExplanationId,
        decayRange,
        dampingRange,
        effectiveDecay,
        effectiveDamping,
        decayEqGate,
        decayEqVisible,
        decayEqBandValues,
        shimmerGate,
        setParam,
        gateFor,
        selectAlgorithm,
        selectSpace,
        changeDecayEqBand,
    };
}

export type ProofChamberPanelModel = ReturnType<typeof useProofChamberPanel>;
