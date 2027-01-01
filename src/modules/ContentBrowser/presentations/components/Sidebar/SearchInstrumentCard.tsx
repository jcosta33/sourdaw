import { type ReactElement } from 'react';

import { type LucideIcon } from 'lucide-react';

import { DawChooserCard } from '#/components/daw/DawChooserCard';

type SearchInstrumentCardProps = {
    icon: LucideIcon;
    label: string;
    badge: string;
    description: string;
    onClick: () => void;
    /** Pre-composed Tailwind classes for accent theming. */
    theme: SearchInstrumentCardTheme;
};

export type SearchInstrumentCardTheme = {
    button: string;
    iconBox: string;
    iconColor: string;
    badgeColor: string;
    glow: string;
};

/** The prior theme card presentation, kept for the browser's search results. */
export const SearchInstrumentCard = ({
    icon: Icon,
    label,
    badge,
    description,
    onClick,
    theme,
}: SearchInstrumentCardProps): ReactElement => (
    <DawChooserCard
        className={`group relative overflow-hidden cursor-pointer bg-surface-tray hover:bg-[color-mix(in_srgb,var(--color-surface-raised)_60%,var(--color-surface-tray))] ${theme.button}`}
        title={label}
        description={description}
        badge={
            <span className={`rounded px-1 py-px text-[8px] font-bold uppercase tracking-wider ${theme.badgeColor}`}>
                {badge}
            </span>
        }
        startSlot={
            <div className={`flex h-9 w-9 items-center justify-center rounded-lg border ${theme.iconBox}`}>
                <Icon className={`size-4.5 ${theme.iconColor}`} />
            </div>
        }
        onClick={onClick}
    >
        <div className={`absolute -top-6 -right-6 w-16 h-16 rounded-full blur-xl pointer-events-none ${theme.glow}`} />
    </DawChooserCard>
);
