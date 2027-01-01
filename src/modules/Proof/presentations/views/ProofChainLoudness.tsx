import { type ReactElement } from 'react';

import { type ProofPatch, type ProofTarget } from '../../models/ProofPatch';
import { getProofLoudnessAlert } from '../../stores/proofLoudnessAlert';
import { resetIntegratedMeters } from '../../useCases/proofParamBridge/resetIntegratedMeters';
import { ProofChainLoudnessDisplay } from '../components/ProofChainLoudnessDisplay';
import { useProofLoudnessHistory } from '../hooks/useProofLoudnessHistory';
import { useProofMeter } from '../hooks/useProofMeter';

type ProofChainLoudnessProps = {
    deviceId: string;
    patch: ProofPatch;
    onSelectTarget: (target: ProofTarget) => void;
};

/** Connects Proof's live loudness history and meters to the Chain loudness screen and target list. */
export const ProofChainLoudness = ({ deviceId, patch, onSelectTarget }: ProofChainLoudnessProps): ReactElement => {
    const samples = useProofLoudnessHistory(deviceId);
    const integratedLufs = useProofMeter(deviceId, (state) => state.integratedLufs);
    const shortTermLufs = useProofMeter(deviceId, (state) => state.outputStLufs);
    const lra = useProofMeter(deviceId, (state) => state.lra);

    const alert = getProofLoudnessAlert({
        target: patch.target,
        targetLufs: patch.targetLufs,
        integratedLufs,
    });
    let alertText: string | null = null;
    if (alert !== null) {
        alertText = `${alert.message} ${alert.advice}`;
    }

    return (
        <ProofChainLoudnessDisplay
            samples={samples}
            target={patch.target}
            targetLufs={patch.targetLufs}
            integratedLufs={integratedLufs}
            shortTermLufs={shortTermLufs}
            lra={lra}
            alertText={alertText}
            onSelectTarget={onSelectTarget}
            onResetLoudness={() => resetIntegratedMeters(deviceId)}
        />
    );
};
