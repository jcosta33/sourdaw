import { type ReactElement } from 'react';

import { InstrumentCard } from '../../../components/Sidebar/InstrumentCard';
import { type DeviceArtId } from '../../../components/Sidebar/deviceArt';

import { type PremiumInstrumentId } from './catalog';

type PremiumInstrumentDefinition = {
    deviceId: DeviceArtId;
    label: string;
    kind: string;
    description: string;
};

export type PremiumInstrumentActions = Record<PremiumInstrumentId, () => void>;

const PREMIUM_INSTRUMENTS: Record<PremiumInstrumentId, PremiumInstrumentDefinition> = {
    fermenter: {
        deviceId: 'fermenter',
        label: 'Fermenter',
        kind: 'Synth',
        description: 'Wavetable + VA oscillators · TPT filter · Mod matrix',
    },
    toaster: {
        deviceId: 'toaster',
        label: 'Toaster',
        kind: 'Drum machine',
        description: '808/909 synth engines · Step sequencer · 16 pads',
    },
    levain: {
        deviceId: 'levain',
        label: 'Levain',
        kind: 'Orchestra',
        description: 'Sample playback · Legato · Expression · Multi-mic',
    },
    crumbs: {
        deviceId: 'crumbs',
        label: 'Crumbs',
        kind: 'Sampler',
        description: 'Quick · Drum · Slice · Warp — drag & drop any audio',
    },
    'grand-boule': {
        deviceId: 'grand-boule',
        label: 'Grand Boule',
        kind: 'Piano',
        description: 'Physical modeling · 88 keys · Modal synthesis · Pedals',
    },
};

type PremiumInstrumentCardsProps = {
    ids: readonly PremiumInstrumentId[];
    actions: PremiumInstrumentActions;
};

export function PremiumInstrumentCards({ ids, actions }: PremiumInstrumentCardsProps): ReactElement {
    return (
        <>
            {ids.map((id) => (
                <PremiumInstrumentCard key={id} id={id} actions={actions} />
            ))}
        </>
    );
}

function PremiumInstrumentCard({
    id,
    actions,
}: {
    id: PremiumInstrumentId;
    actions: PremiumInstrumentActions;
}): ReactElement {
    const instrument = PREMIUM_INSTRUMENTS[id];
    return (
        <InstrumentCard
            deviceId={instrument.deviceId}
            label={instrument.label}
            kind={instrument.kind}
            description={instrument.description}
            onClick={actions[id]}
        />
    );
}
