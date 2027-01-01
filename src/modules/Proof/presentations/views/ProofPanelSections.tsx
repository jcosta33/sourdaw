import { type ReactElement } from 'react';

import { type GestureAuthority } from '#/components/daw/RotaryKnob';
import { Stack } from '#/components/layout';

import { type ProofPatch } from '../../models/ProofPatch';
import { ProofDynSection } from '../components/ProofDynSection';
import { ProofEqSection } from '../components/ProofEqSection';
import { ProofExciterSection } from '../components/ProofExciterSection';
import { ProofImagerSection } from '../components/ProofImagerSection';
import { ProofLimiterSection } from '../components/ProofLimiterSection';
import { useProofMeter } from '../hooks/useProofMeter';

import { ProofMacros } from './ProofMacrosSection';
import { ProofMetering } from './ProofMeteringSection';
import { areDynGrEqual } from './ProofMeterLeaves';
import { type ProofPatchChange, type ProofSection } from './proofPanelModel';
import { ProofSignalChain } from './ProofSignalChainSection';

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

const ProofChainSection = ({
    patch,
    deviceId,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
    onChainReorder,
}: Omit<ProofSectionContentProps, 'section' | 'onLookaheadCancel'>): ReactElement => (
    <Stack gap={3}>
        <ProofMacros
            patch={patch}
            deviceId={deviceId}
            gestureOwner={gestureOwner}
            gestureAuthority={gestureAuthority}
            onPatchChange={onPatchChange}
        />
        <ProofSignalChain
            patch={patch}
            deviceId={deviceId}
            gestureOwner={gestureOwner}
            gestureAuthority={gestureAuthority}
            onPatchChange={onPatchChange}
            onChainReorder={onChainReorder}
        />
    </Stack>
);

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

    switch (section) {
        case 'Chain':
            return (
                <ProofChainSection
                    patch={patch}
                    deviceId={deviceId}
                    gestureOwner={gestureOwner}
                    gestureAuthority={gestureAuthority}
                    onPatchChange={onPatchChange}
                    onChainReorder={onChainReorder}
                />
            );
        case 'EQ':
            return (
                <ProofEqSection
                    patch={patch}
                    gestureOwner={gestureOwner}
                    gestureAuthority={gestureAuthority}
                    onPatchChange={onPatchChange}
                />
            );
        case 'Dynamics':
            return (
                <ProofDynSectionWithMeters
                    patch={patch}
                    deviceId={deviceId}
                    gestureOwner={gestureOwner}
                    gestureAuthority={gestureAuthority}
                    onPatchChange={onPatchChange}
                />
            );
        case 'Imager':
            return (
                <ProofImagerSectionWithMeters
                    patch={patch}
                    deviceId={deviceId}
                    gestureOwner={gestureOwner}
                    gestureAuthority={gestureAuthority}
                    onPatchChange={onPatchChange}
                />
            );
        case 'Exciter':
            return (
                <ProofExciterSection
                    patch={patch}
                    gestureOwner={gestureOwner}
                    gestureAuthority={gestureAuthority}
                    onPatchChange={onPatchChange}
                />
            );
        case 'Limiter':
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
        case 'Metering':
            return <ProofMetering patch={patch} deviceId={deviceId} />;
    }
}

export const ProofSectionContent = (props: ProofSectionContentProps): ReactElement => (
    <section aria-label={`${props.section} controls`} className="proof-window min-w-0 p-3">
        {renderSectionBody(props)}
    </section>
);

type SectionWithMetersProps = {
    patch: ProofPatch;
    deviceId: string;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onPatchChange: ProofPatchChange;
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

    return (
        <ProofDynSection
            patch={patch}
            dynGr={dynGr}
            gestureOwner={gestureOwner}
            gestureAuthority={gestureAuthority}
            onPatchChange={onPatchChange}
        />
    );
};

const ProofImagerSectionWithMeters = ({
    patch,
    deviceId,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: SectionWithMetersProps): ReactElement => {
    const correlation = useProofMeter(deviceId, (state) => state.correlation);

    return (
        <ProofImagerSection
            patch={patch}
            correlation={correlation}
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
