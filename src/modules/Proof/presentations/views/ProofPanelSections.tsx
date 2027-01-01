import { type ReactElement } from 'react';

import { type GestureAuthority } from '#/components/daw/RotaryKnob';

import { type ProofPatch } from '../../models/ProofPatch';
import { getProofLoudnessAlert } from '../../stores/proofLoudnessAlert';
import { ProofDynTab } from '../components/ProofDynTab';
import { ProofEqTab } from '../components/ProofEqTab';
import { ProofExciterTab } from '../components/ProofExciterTab';
import { ProofImagerTab } from '../components/ProofImagerTab';
import { ProofLimiterSection } from '../components/ProofLimiterSection';
import { useProofMeter } from '../hooks/useProofMeter';

import { ProofChainRow } from './ProofChainRow';
import { ProofMetering } from './ProofMeteringSection';
import { areDynGrEqual } from './ProofMeterLeaves';
import { type ProofPatchChange, type ProofSection } from './proofPanelModel';

type ProofSectionContentProps = {
    section: ProofSection;
    patch: ProofPatch;
    deviceId: string;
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
        gestureOwner,
        gestureAuthority,
        onPatchChange,
        onChainReorder,
        onLookaheadCancel,
    } = props;

    if (section === 'Chain') {
        return (
            <ProofChainRow
                deviceId={deviceId}
                patch={patch}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onPatchChange={onPatchChange}
                onChainReorder={onChainReorder}
            />
        );
    }
    if (section === 'EQ') {
        return (
            <ProofEqTabWithAlert
                patch={patch}
                deviceId={deviceId}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onPatchChange={onPatchChange}
            />
        );
    }
    if (section === 'Dynamics') {
        return (
            <ProofDynSectionWithMeters
                patch={patch}
                deviceId={deviceId}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onPatchChange={onPatchChange}
            />
        );
    }
    if (section === 'Imager') {
        return (
            <ProofImagerTabWithMeters
                patch={patch}
                deviceId={deviceId}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onPatchChange={onPatchChange}
            />
        );
    }
    if (section === 'Exciter') {
        return (
            <ProofExciterTabWithAlert
                patch={patch}
                deviceId={deviceId}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onPatchChange={onPatchChange}
            />
        );
    }
    if (section === 'Limiter') {
        return (
            <ProofLimiterSectionWithMeters
                onLookaheadCancel={onLookaheadCancel}
                patch={patch}
                deviceId={deviceId}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onPatchChange={onPatchChange}
            />
        );
    }
    return <ProofMetering patch={patch} deviceId={deviceId} />;
}

export const ProofSectionContent = (props: ProofSectionContentProps): ReactElement => {
    if (props.section === 'Chain') {
        return (
            <section aria-label="Chain controls" className="min-w-0">
                {renderSectionBody(props)}
            </section>
        );
    }

    if (
        props.section === 'EQ' ||
        props.section === 'Dynamics' ||
        props.section === 'Imager' ||
        props.section === 'Exciter'
    ) {
        return (
            <section aria-label={`${props.section} controls`} className="flex min-h-0 min-w-0 flex-1 flex-col">
                {renderSectionBody(props)}
            </section>
        );
    }

    return (
        <section aria-label={`${props.section} controls`} className="proof-window min-w-0 p-3">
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
    patch,
    deviceId,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: SectionWithMetersProps): ReactElement => {
    const correlation = useProofMeter(deviceId, (state) => state.correlation);
    const hasAlert = useProofHasAlert(deviceId, patch);

    return (
        <ProofImagerTab
            deviceId={deviceId}
            patch={patch}
            correlation={correlation}
            hasAlert={hasAlert}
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

const ProofLimiterSectionWithMeters = ({
    onLookaheadCancel,
    patch,
    deviceId,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: SectionWithMetersProps & { onLookaheadCancel: () => void }): ReactElement => {
    const limiterGrDb = useProofMeter(deviceId, (state) => state.limiterGrDb);
    const truePeakDb = useProofMeter(deviceId, (state) => state.truePeakDb);

    return (
        <ProofLimiterSection
            onLookaheadCancel={onLookaheadCancel}
            patch={patch}
            limiterGrDb={limiterGrDb}
            truePeakDb={truePeakDb}
            gestureOwner={gestureOwner}
            gestureAuthority={gestureAuthority}
            onPatchChange={onPatchChange}
        />
    );
};
