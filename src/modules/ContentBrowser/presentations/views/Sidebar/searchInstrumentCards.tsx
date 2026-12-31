import { type ReactElement } from 'react';

import {
    AudioLines,
    Bug,
    Disc3,
    Drum,
    Gauge,
    GitBranch,
    Guitar,
    Layers,
    Music,
    Music2,
    Piano,
    Shield,
    Waves as WavesIcon,
    type LucideIcon,
} from 'lucide-react';

import { SearchInstrumentCard, type SearchInstrumentCardTheme } from '../../components/Sidebar/SearchInstrumentCard';

import { type PremiumInstrumentId } from './instrumentsTab/catalog';
import { type PremiumInstrumentActions } from './instrumentsTab/premiumInstrumentCards';

type SearchPremiumInstrumentDefinition = {
    icon: LucideIcon;
    label: string;
    badge: string;
    description: string;
    theme: SearchInstrumentCardTheme;
};

export const FERMENTER_THEME: SearchInstrumentCardTheme = {
    button: 'bg-gradient-to-br from-[var(--color-accent-sage)]/10 via-surface-raised to-[var(--color-accent-sage)]/5 not-focus-visible:hover:from-[var(--color-accent-sage)]/15',
    iconBox:
        'bg-[var(--color-accent-sage)]/(--label-tint-share) border-[var(--color-accent-sage)]/20 shadow-[0_0_12px_rgba(138,168,138,0.15)]',
    iconColor: 'text-[var(--color-accent-sage)]',
    badgeColor: 'bg-[var(--color-accent-sage)]/(--card-label-tint-share) text-[var(--color-accent-sage)]',
    glow: 'bg-[var(--color-accent-sage)]/8',
};

export const TOASTER_THEME: SearchInstrumentCardTheme = {
    button: 'bg-gradient-to-br from-[var(--color-accent-peach)]/10 via-surface-raised to-[var(--color-accent-peach)]/5 not-focus-visible:hover:from-[var(--color-accent-peach)]/15',
    iconBox:
        'bg-[var(--color-accent-peach)]/(--label-tint-share) border-[var(--color-accent-peach)]/20 shadow-[0_0_12px_rgba(201,160,122,0.15)]',
    iconColor: 'text-[var(--color-accent-peach)]',
    badgeColor: 'bg-[var(--color-accent-peach)]/(--card-label-tint-share) text-[var(--color-accent-peach)]',
    glow: 'bg-[var(--color-accent-peach)]/8',
};

export const LEVAIN_THEME: SearchInstrumentCardTheme = {
    button: 'bg-gradient-to-br from-[var(--color-accent-coral)]/10 via-surface-raised to-[var(--color-accent-coral)]/5 not-focus-visible:hover:from-[var(--color-accent-coral)]/15',
    iconBox:
        'bg-[var(--color-accent-coral)]/(--label-tint-share) border-[var(--color-accent-coral)]/20 shadow-[0_0_12px_rgba(224,122,110,0.15)]',
    iconColor: 'text-[var(--color-accent-coral)]',
    badgeColor: 'bg-[var(--color-accent-coral)]/(--card-label-tint-share) text-[var(--color-accent-coral)]',
    glow: 'bg-[var(--color-accent-coral)]/8',
};

export const PROOF_THEME: SearchInstrumentCardTheme = {
    button: 'bg-gradient-to-br from-[var(--color-accent-cyan)]/10 via-surface-raised to-[var(--color-accent-cyan)]/5 not-focus-visible:hover:from-[var(--color-accent-cyan)]/15',
    iconBox:
        'bg-[var(--color-accent-cyan)]/(--label-tint-share) border-[var(--color-accent-cyan)]/20 shadow-[0_0_12px_rgba(127,184,196,0.15)]',
    iconColor: 'text-[var(--color-accent-cyan)]',
    badgeColor: 'bg-[var(--color-accent-cyan)]/(--card-label-tint-share) text-[var(--color-accent-cyan)]',
    glow: 'bg-[var(--color-accent-cyan)]/8',
};

export const KNEAD_THEME: SearchInstrumentCardTheme = {
    button: 'bg-gradient-to-br from-[var(--color-accent-pink)]/10 via-surface-raised to-[var(--color-accent-pink)]/5 not-focus-visible:hover:from-[var(--color-accent-pink)]/15',
    iconBox:
        'bg-[var(--color-accent-pink)]/(--label-tint-share) border-[var(--color-accent-pink)]/20 shadow-[0_0_12px_rgba(193,143,163,0.15)]',
    iconColor: 'text-[var(--color-accent-pink)]',
    badgeColor: 'bg-[var(--color-accent-pink)]/(--card-label-tint-share) text-[var(--color-accent-pink)]',
    glow: 'bg-[var(--color-accent-pink)]/8',
};

export const SCORING_THEME: SearchInstrumentCardTheme = {
    button: 'bg-gradient-to-br from-[var(--color-accent-indigo)]/10 via-surface-raised to-[var(--color-accent-indigo)]/5 not-focus-visible:hover:from-[var(--color-accent-indigo)]/15',
    iconBox:
        'bg-[var(--color-accent-indigo)]/(--label-tint-share) border-[var(--color-accent-indigo)]/20 shadow-[0_0_12px_rgba(74,96,160,0.15)]',
    iconColor: 'text-[var(--color-accent-indigo)]',
    badgeColor: 'bg-[var(--color-accent-indigo)]/(--card-label-tint-share) text-[var(--color-accent-indigo)]',
    glow: 'bg-[var(--color-accent-indigo)]/8',
};

export const DUTCH_OVEN_THEME: SearchInstrumentCardTheme = {
    button: 'bg-gradient-to-br from-[var(--color-accent-amber)]/10 via-surface-raised to-[var(--color-accent-amber)]/5 not-focus-visible:hover:from-[var(--color-accent-amber)]/15',
    iconBox:
        'bg-[var(--color-accent-amber)]/(--label-tint-share) border-[var(--color-accent-amber)]/20 shadow-[0_0_12px_rgba(196,170,95,0.15)]',
    iconColor: 'text-[var(--color-accent-amber)]',
    badgeColor: 'bg-[var(--color-accent-amber)]/(--card-label-tint-share) text-[var(--color-accent-amber)]',
    glow: 'bg-[var(--color-accent-amber)]/8',
};

export const GLUTEN_THEME: SearchInstrumentCardTheme = {
    button: 'bg-gradient-to-br from-[var(--color-accent-lavender)]/10 via-surface-raised to-[var(--color-accent-lavender)]/5 not-focus-visible:hover:from-[var(--color-accent-lavender)]/15',
    iconBox:
        'bg-[var(--color-accent-lavender)]/(--label-tint-share) border-[var(--color-accent-lavender)]/20 shadow-[0_0_12px_rgba(168,155,196,0.15)]',
    iconColor: 'text-[var(--color-accent-lavender)]',
    badgeColor: 'bg-[var(--color-accent-lavender)]/(--card-label-tint-share) text-[var(--color-accent-lavender)]',
    glow: 'bg-[var(--color-accent-lavender)]/8',
};

export const BACTERIA_THEME: SearchInstrumentCardTheme = {
    button: 'bg-gradient-to-br from-[var(--color-accent-mint-bright)]/10 via-surface-raised to-[var(--color-accent-mint-bright)]/5 not-focus-visible:hover:from-[var(--color-accent-mint-bright)]/15',
    iconBox:
        'bg-[var(--color-accent-mint-bright)]/(--label-tint-share) border-[var(--color-accent-mint-bright)]/20 shadow-[0_0_12px_rgba(102,210,165,0.15)]',
    iconColor: 'text-[var(--color-accent-mint-bright)]',
    badgeColor: 'bg-[var(--color-accent-mint-bright)]/(--card-label-tint-share) text-[var(--color-accent-mint-bright)]',
    glow: 'bg-[var(--color-accent-mint-bright)]/8',
};

export const GRINDER_THEME: SearchInstrumentCardTheme = {
    button: 'bg-gradient-to-br from-[var(--color-accent-orange)]/10 via-surface-raised to-[var(--color-accent-orange)]/5 not-focus-visible:hover:from-[var(--color-accent-orange)]/15',
    iconBox:
        'bg-[var(--color-accent-orange)]/(--label-tint-share) border-[var(--color-accent-orange)]/20 shadow-[0_0_12px_rgba(241,165,75,0.15)]',
    iconColor: 'text-[var(--color-accent-orange)]',
    badgeColor: 'bg-[var(--color-accent-orange)]/(--card-label-tint-share) text-[var(--color-accent-orange)]',
    glow: 'bg-[var(--color-accent-orange)]/8',
};

export const YEAST_THEME: SearchInstrumentCardTheme = {
    button: 'bg-gradient-to-br from-[var(--color-accent-rose)]/10 via-surface-raised to-[var(--color-accent-rose)]/5 not-focus-visible:hover:from-[var(--color-accent-rose)]/15',
    iconBox:
        'bg-[var(--color-accent-rose)]/(--label-tint-share) border-[var(--color-accent-rose)]/20 shadow-[0_0_12px_rgba(192,96,112,0.15)]',
    iconColor: 'text-[var(--color-accent-rose)]',
    badgeColor: 'bg-[var(--color-accent-rose)]/(--card-label-tint-share) text-[var(--color-accent-rose)]',
    glow: 'bg-[var(--color-accent-rose)]/8',
};

export const CRUMBS_THEME: SearchInstrumentCardTheme = {
    button: 'bg-gradient-to-br from-[var(--color-accent-lavender)]/10 via-surface-raised to-[var(--color-accent-lavender)]/5 not-focus-visible:hover:from-[var(--color-accent-lavender)]/15',
    iconBox:
        'bg-[var(--color-accent-lavender)]/(--label-tint-share) border-[var(--color-accent-lavender)]/20 shadow-[0_0_12px_rgba(168,155,196,0.15)]',
    iconColor: 'text-[var(--color-accent-lavender)]',
    badgeColor: 'bg-[var(--color-accent-lavender)]/(--card-label-tint-share) text-[var(--color-accent-lavender)]',
    glow: 'bg-[var(--color-accent-lavender)]/8',
};

export const GRAND_BOULE_THEME: SearchInstrumentCardTheme = {
    button: 'bg-gradient-to-br from-neutral-300/10 via-surface-raised to-neutral-400/5 not-focus-visible:hover:from-neutral-300/15',
    iconBox: 'bg-neutral-300/15 border-neutral-400/20 shadow-[0_0_12px_rgba(200,200,200,0.10)]',
    iconColor: 'text-text-secondary',
    badgeColor: 'bg-neutral-400/20 text-text-secondary',
    glow: 'bg-neutral-400/8',
};

export const CRUST_THEME: SearchInstrumentCardTheme = {
    button: 'bg-gradient-to-br from-[var(--color-accent-copper)]/10 via-surface-raised to-[var(--color-accent-copper)]/5 not-focus-visible:hover:from-[var(--color-accent-copper)]/15',
    iconBox:
        'bg-[var(--color-accent-copper)]/(--label-tint-share) border-[var(--color-accent-copper)]/20 shadow-[0_0_12px_rgba(184,136,104,0.15)]',
    iconColor: 'text-[var(--color-accent-copper)]',
    badgeColor: 'bg-[var(--color-accent-copper)]/(--card-label-tint-share) text-[var(--color-accent-copper)]',
    glow: 'bg-[var(--color-accent-copper)]/8',
};

type PremiumInstrumentCardsProps = {
    ids: readonly PremiumInstrumentId[];
    actions: PremiumInstrumentActions;
};

const PREMIUM_INSTRUMENTS: Record<PremiumInstrumentId, SearchPremiumInstrumentDefinition> = {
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

export function SearchPremiumInstrumentCards({ ids, actions }: PremiumInstrumentCardsProps): ReactElement {
    return (
        <>
            {ids.map((id) => (
                <SearchPremiumInstrumentCard key={id} id={id} actions={actions} />
            ))}
        </>
    );
}

function SearchPremiumInstrumentCard({
    id,
    actions,
}: {
    id: PremiumInstrumentId;
    actions: PremiumInstrumentActions;
}): ReactElement {
    const instrument = PREMIUM_INSTRUMENTS[id];
    return (
        <SearchInstrumentCard
            icon={instrument.icon}
            label={instrument.label}
            badge={instrument.badge}
            description={instrument.description}
            onClick={actions[id]}
            theme={instrument.theme}
        />
    );
}

const YEAST_DESCRIPTION = 'Arpeggiator · Chord Generator · Scale Quantizer';

type SearchPremiumEffectId =
    'proof' | 'gluten' | 'crust' | 'dutch-oven' | 'native-scoring' | 'grinder' | 'bacteria' | 'yeast';

type SearchPremiumEffectDefinition = {
    icon: LucideIcon;
    label: string;
    badge: string;
    description: string;
    theme: SearchInstrumentCardTheme;
};

const PREMIUM_EFFECTS: Record<SearchPremiumEffectId, SearchPremiumEffectDefinition> = {
    proof: {
        icon: Shield,
        label: 'Proof',
        badge: 'Mastering',
        description: 'EQ · Multiband Dynamics · Imager',
        theme: PROOF_THEME,
    },
    gluten: {
        icon: Gauge,
        label: 'Gluten',
        badge: 'Dynamics',
        description: 'Bus compressor · SSL-style',
        theme: GLUTEN_THEME,
    },
    crust: {
        icon: Layers,
        label: 'Crust',
        badge: 'Limiter',
        description: 'Mastering-grade limiter',
        theme: CRUST_THEME,
    },
    'dutch-oven': {
        icon: WavesIcon,
        label: 'Dutch Oven',
        badge: 'Reverb',
        description: 'Dattorro plate · FDN · Convolution',
        theme: DUTCH_OVEN_THEME,
    },
    'native-scoring': {
        icon: AudioLines,
        label: 'Scoring',
        badge: 'Tuner',
        description: 'Peterson-grade strobe · Polyphonic',
        theme: SCORING_THEME,
    },
    grinder: {
        icon: Guitar,
        label: 'Grinder',
        badge: 'Amp Sim',
        description: 'Tube amp · Cabinet · Pedalboard · Neural capture',
        theme: GRINDER_THEME,
    },
    bacteria: {
        icon: Bug,
        label: 'Bacteria',
        badge: 'Creative FX',
        description: 'Multi-band mangler · Distortion · Granular · Spectral',
        theme: BACTERIA_THEME,
    },
    yeast: {
        icon: GitBranch,
        label: 'Yeast',
        badge: 'MIDI FX',
        description: YEAST_DESCRIPTION,
        theme: YEAST_THEME,
    },
};

export function SearchPremiumEffectCard({
    id,
    onClick,
}: {
    id: SearchPremiumEffectId;
    onClick: () => void;
}): ReactElement {
    const effect = PREMIUM_EFFECTS[id];
    return (
        <SearchInstrumentCard
            icon={effect.icon}
            label={effect.label}
            badge={effect.badge}
            description={effect.description}
            onClick={onClick}
            theme={effect.theme}
        />
    );
}
