import { type ReactElement } from 'react';

import { type ProofPatch, type ProofTarget } from '../../models/ProofPatch';
import { getProofLoudnessAlert } from '../../stores/proofLoudnessAlert';
import { resetIntegratedMeters } from '../../useCases/proofParamBridge/resetIntegratedMeters';
import { ProofTabFooterStrip } from '../components/ProofTabFooterStrip';
import { useProofMeter } from '../hooks/useProofMeter';

export type ProofTabFooterProps = {
    deviceId: string;
    patch: ProofPatch;
    onSelectTarget: (target: ProofTarget) => void;
};

/** Connects Proof's live meters and reset action to the shared 42px tab footer strip. */
export const ProofTabFooter = ({ deviceId, patch, onSelectTarget }: ProofTabFooterProps): ReactElement => {
    const inputLufs = useProofMeter(deviceId, (state) => state.inputLufs);
    const outputLufs = useProofMeter(deviceId, (state) => state.outputLufs);
    const truePeakDb = useProofMeter(deviceId, (state) => state.truePeakDb);
    const integratedLufs = useProofMeter(deviceId, (state) => state.integratedLufs);
    const shortTermLufs = useProofMeter(deviceId, (state) => state.outputStLufs);
    const lra = useProofMeter(deviceId, (state) => state.lra);
    const correlation = useProofMeter(deviceId, (state) => state.correlation);
    const limiterGrDb = useProofMeter(deviceId, (state) => state.limiterGrDb);

    const alert = getProofLoudnessAlert({
        target: patch.target,
        targetLufs: patch.targetLufs,
        integratedLufs,
    });
    let alertText: string | null = null;
    if (alert !== null) {
        alertText = `${alert.message} ${alert.advice}`;
    }
    const absReduction = Math.abs(limiterGrDb);
    const reductionDb = patch.limBypassed ? 0 : absReduction;

    return (
        <ProofTabFooterStrip
            inputLufs={inputLufs}
            outputLufs={outputLufs}
            truePeakDb={truePeakDb}
            integratedLufs={integratedLufs}
            shortTermLufs={shortTermLufs}
            lra={lra}
            correlation={correlation}
            reductionDb={reductionDb}
            target={patch.target}
            targetLufs={patch.targetLufs}
            alertText={alertText}
            onSelectTarget={onSelectTarget}
            onResetLoudness={() => resetIntegratedMeters(deviceId)}
        />
    );
};
