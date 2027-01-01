import { type ReactElement } from 'react';

import { type GestureAuthority } from '#/components/daw/RotaryKnob';

import { type ProofPatch } from '../../models/ProofPatch';
import { getProofLoudnessAlert } from '../../stores/proofLoudnessAlert';
import { resetIntegratedMeters } from '../../useCases/proofParamBridge/resetIntegratedMeters';
import { ProofDynTab } from '../components/ProofDynTab';
import { ProofEqTab } from '../components/ProofEqTab';
import { ProofExciterTab } from '../components/ProofExciterTab';
import { ProofImagerTab } from '../components/ProofImagerTab';
import { ProofLimiterTab } from '../components/ProofLimiterTab';
import { ProofMeteringTab } from '../components/ProofMeteringTab';
import { resolveLimiterTaps, type TapPeakPair } from '../helpers/proofChainStageMath';
import { useProofAnalyser } from '../hooks/useProofAnalyser';
import { useProofLoudnessHistory } from '../hooks/useProofLoudnessHistory';
import { useProofMeter } from '../hooks/useProofMeter';

import { ProofChainRow } from './ProofChainRow';
import { areDynGrEqual } from './ProofMeterLeaves';
import { type ProofPatchChange, type ProofSection } from './proofPanelModel';

type ProofSectionContentProps = {
    section: ProofSection;
    patch: ProofPatch;
    deviceId: string;
    lastActiveMonoBassFreq: number;
    gestureOwner: number;
    gestureAuthority: GestureAuthority;
    onPatchChange: ProofPatchChange;
    onLookaheadCancel: () => void;
    onChainReorder: (order: ProofPatch['chainOrder']) => void;
};

function renderSectionBody(props: ProofSectionContentProps): ReactElement {
    const {
        section,
        patch,
        deviceId,
        lastActiveMonoBassFreq,
        gestureOwner,
        gestureAuthority,
        onPatchChange,
        onChainReorder,
        onLookaheadCancel,
    } = props;
    const sharedProps = { patch, deviceId, gestureOwner, gestureAuthority, onPatchChange };

    if (section === 'Chain') {
        return <ProofChainRow {...sharedProps} onChainReorder={onChainReorder} />;
    }
    if (section === 'EQ') {
        return <ProofEqTabWithAlert {...sharedProps} />;
    }
    if (section === 'Dynamics') {
        return <ProofDynSectionWithMeters {...sharedProps} />;
    }
    if (section === 'Imager') {
        return <ProofImagerTabWithMeters {...sharedProps} lastActiveMonoBassFreq={lastActiveMonoBassFreq} />;
    }
    if (section === 'Exciter') {
        return <ProofExciterTabWithAlert {...sharedProps} />;
    }
    if (section === 'Limiter') {
        return <ProofLimiterTabWithMeters {...sharedProps} onLookaheadCancel={onLookaheadCancel} />;
    }
    return <ProofMeteringTabWithMeters patch={patch} deviceId={deviceId} />;
}

export const ProofSectionContent = (props: ProofSectionContentProps): ReactElement => {
    if (props.section === 'Chain') {
        return (
            <section aria-label="Chain controls" className="min-w-0">
                {renderSectionBody(props)}
            </section>
        );
    }

    return (
        <section aria-label={`${props.section} controls`} className="flex min-h-0 min-w-0 flex-1 flex-col">
            {renderSectionBody(props)}
        </section>
    );
};

type SectionWithMetersProps = {
    patch: ProofPatch;
    deviceId: string;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onPatchChange: ProofPatchChange;
};

function areTapPeaksListEqual(a: readonly TapPeakPair[], b: readonly TapPeakPair[]): boolean {
    if (a.length !== b.length) {
        return false;
    }
    for (let i = 0; i < a.length; i += 1) {
        const left = a[i];
        const right = b[i];
        if (left?.peakL !== right?.peakL || left?.peakR !== right?.peakR) {
            return false;
        }
    }
    return true;
}

function useProofHasAlert(deviceId: string, patch: ProofPatch): boolean {
    return useProofMeter(
        deviceId,
        (state) =>
            getProofLoudnessAlert({
                target: patch.target,
                targetLufs: patch.targetLufs,
                integratedLufs: state.integratedLufs,
            }) !== null
    );
}

const ProofEqTabWithAlert = ({
    patch,
    deviceId,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: SectionWithMetersProps): ReactElement => {
    const hasAlert = useProofHasAlert(deviceId, patch);

    return (
        <ProofEqTab
            patch={patch}
            hasAlert={hasAlert}
            gestureOwner={gestureOwner}
            gestureAuthority={gestureAuthority}
            onPatchChange={onPatchChange}
        />
    );
};

const ProofDynSectionWithMeters = ({
    patch,
    deviceId,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: SectionWithMetersProps): ReactElement => {
    // Compared by value: the engine hands the store a fresh gain-reduction array
    // per frame, so identity alone would re-render the whole dynamics section
    // ~62 times a second while the numbers sit still.
    const dynGr = useProofMeter(deviceId, (state) => state.dynGr, areDynGrEqual);
    const hasAlert = useProofHasAlert(deviceId, patch);

    return (
        <ProofDynTab
            patch={patch}
            dynGr={dynGr}
            hasAlert={hasAlert}
            gestureOwner={gestureOwner}
            gestureAuthority={gestureAuthority}
            onPatchChange={onPatchChange}
        />
    );
};

const ProofImagerTabWithMeters = ({
    lastActiveMonoBassFreq,
    patch,
    deviceId,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: SectionWithMetersProps & { lastActiveMonoBassFreq: number }): ReactElement => {
    const correlation = useProofMeter(deviceId, (state) => state.correlation);
    const hasAlert = useProofHasAlert(deviceId, patch);

    return (
        <ProofImagerTab
            deviceId={deviceId}
            patch={patch}
            correlation={correlation}
            hasAlert={hasAlert}
            lastActiveMonoBassFreq={lastActiveMonoBassFreq}
            gestureOwner={gestureOwner}
            gestureAuthority={gestureAuthority}
            onPatchChange={onPatchChange}
        />
    );
};

const ProofExciterTabWithAlert = ({
    patch,
    deviceId,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: SectionWithMetersProps): ReactElement => {
    const hasAlert = useProofHasAlert(deviceId, patch);

    return (
        <ProofExciterTab
            patch={patch}
            hasAlert={hasAlert}
            gestureOwner={gestureOwner}
            gestureAuthority={gestureAuthority}
            onPatchChange={onPatchChange}
        />
    );
};

const ProofLimiterTabWithMeters = ({
    onLookaheadCancel,
    patch,
    deviceId,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: SectionWithMetersProps & { onLookaheadCancel: () => void }): ReactElement => {
    const limiterGrDb = useProofMeter(deviceId, (state) => state.limiterGrDb);
    const truePeakDb = useProofMeter(deviceId, (state) => state.truePeakDb);
    const tapPeaks = useProofMeter(deviceId, (state) => state.tapPeaks, areTapPeaksListEqual);
    const hasAlert = useProofHasAlert(deviceId, patch);
    const { before, after } = resolveLimiterTaps({
        chainOrder: patch.chainOrder,
        tapPeaks,
        inputGain: patch.inputGain,
    });

    return (
        <ProofLimiterTab
            patch={patch}
            limiterGrDb={limiterGrDb}
            truePeakDb={truePeakDb}
            beforeTap={before}
            afterTap={after}
            hasAlert={hasAlert}
            gestureOwner={gestureOwner}
            gestureAuthority={gestureAuthority}
            onPatchChange={onPatchChange}
            onLookaheadCancel={onLookaheadCancel}
        />
    );
};

const ProofMeteringTabWithMeters = ({ patch, deviceId }: { patch: ProofPatch; deviceId: string }): ReactElement => {
    const { status, fftData, fftVersion, sampleRate, fftSize } = useProofAnalyser(deviceId);
    const samples = useProofLoudnessHistory(deviceId);
    const inputLufs = useProofMeter(deviceId, (state) => state.inputLufs);
    const outputLufs = useProofMeter(deviceId, (state) => state.outputLufs);
    const integratedLufs = useProofMeter(deviceId, (state) => state.integratedLufs);
    const correlation = useProofMeter(deviceId, (state) => state.correlation);
    const hasAlert = useProofHasAlert(deviceId, patch);

    return (
        <ProofMeteringTab
            patch={patch}
            samples={samples}
            inputLufs={inputLufs}
            outputLufs={outputLufs}
            integratedLufs={integratedLufs}
            correlation={correlation}
            analyserStatus={status}
            fftData={fftData}
            fftVersion={fftVersion}
            sampleRate={sampleRate}
            fftSize={fftSize}
            hasAlert={hasAlert}
            onResetLoudness={() => resetIntegratedMeters(deviceId)}
        />
    );
};
