import { type ComponentProps, type ReactElement } from 'react';

import { Disc3, Drum, Music, Music2, Piano, type LucideIcon } from 'lucide-react';

import {
    InstrumentCard,
    FERMENTER_THEME,
    TOASTER_THEME,
    LEVAIN_THEME,
    CRUMBS_THEME,
    GRAND_BOULE_THEME,
} from '../../../components/Sidebar/InstrumentCard';

import { type PremiumInstrumentId } from './catalog';

type InstrumentCardTheme = ComponentProps<typeof InstrumentCard>['theme'];

type PremiumInstrumentDefinition = {
    icon: LucideIcon;
    label: string;
    badge: string;
    description: string;
    theme: InstrumentCardTheme;
};

export type PremiumInstrumentActions = Record<PremiumInstrumentId, () => void>;

const PREMIUM_INSTRUMENTS: Record<PremiumInstrumentId, PremiumInstrumentDefinition> = {
    fermenter: {
        icon: Music2,
        label: 'Fermenter',
        badge: 'Synth',
        description: 'Wavetable + VA oscillators · TPT filter · Mod matrix',
        theme: FERMENTER_THEME,
    },
    toaster: {
        icon: Drum,
        label: 'Toaster',
        badge: 'Drums',
        description: '808/909 synth engines · Step sequencer · 16 pads',
        theme: TOASTER_THEME,
    },
    levain: {
        icon: Music,
        label: 'Levain',
        badge: 'Orchestra',
        description: 'Sample playback · Legato · Expression · Multi-mic',
        theme: LEVAIN_THEME,
    },
    crumbs: {
        icon: Disc3,
        label: 'Crumbs',
        badge: 'Sample',
        description: 'Quick · Drum · Slice · Warp — drag & drop any audio',
        theme: CRUMBS_THEME,
    },
    'grand-boule': {
        icon: Piano,
        label: 'Grand Boule',
        badge: 'Piano',
        description: 'Physical modeling · 88 keys · Modal synthesis · Pedals',
        theme: GRAND_BOULE_THEME,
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
            icon={instrument.icon}
            label={instrument.label}
            badge={instrument.badge}
            description={instrument.description}
            onClick={actions[id]}
            theme={instrument.theme}
        />
    );
}
