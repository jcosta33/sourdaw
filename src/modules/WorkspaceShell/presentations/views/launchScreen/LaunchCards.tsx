import { type ComponentProps, type CSSProperties, type ReactElement } from 'react';

import { FolderOpen } from 'lucide-react';

import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { SourdawLogo } from '../../components/SourdawLogo';

import type { TemplateGallery } from '#/modules/Project/presentations/views';
import type { getRecentProjects, listStoredProjects } from '#/modules/Project/useCases';

export type LaunchView = 'home' | 'grid' | 'all-projects' | 'loading';
export type GalleryCategory = NonNullable<ComponentProps<typeof TemplateGallery>['initialCategory']>;
export type RecentProject = ReturnType<typeof getRecentProjects>[number];
export type StoredProject = Awaited<ReturnType<typeof listStoredProjects>>[number];
export type ReadableStoredProject = Extract<StoredProject, { readonly status: 'readable' }>;

export const LOADING_QUIPS = [
    'Preheating the oven…',
    'Feeding the starter…',
    'Kneading the dough…',
    'Letting it rise…',
    'Proofing the mix…',
    'Scoring the loaf…',
    'Warming up the crust…',
    'Checking the gluten structure…',
    'Activating the yeast…',
    'Adding a pinch of reverb…',
    'Almost golden brown…',
];

const FALLBACK_TAGLINE = 'Fresh beats, zero preservatives.';
const BREAD_TAGLINES = [
    FALLBACK_TAGLINE,
    'Let it rise. Then drop it.',
    'Knead it. Proof it. Ship it.',
    'The best thing since sliced tracks.',
    'Baked from scratch, mixed to perfection.',
    'Your starter is ready.',
    'Good music takes time to proof.',
    'Roll up your sleeves.',
];

const randomTagline = BREAD_TAGLINES[Math.floor(Math.random() * BREAD_TAGLINES.length)] ?? FALLBACK_TAGLINE;

export const RECENT_PROJECTS_LIMIT = 5;
export const PROJECT_ACTIVATION_FAILURE_MESSAGE = 'Failed to create a new project.';
export const UNSUPPORTED_DROP_MESSAGE = 'No supported audio or MIDI files were dropped.';

export const formatRelativeTime = (timestamp: number): string => {
    const diff = Date.now() - timestamp;
    const seconds = Math.floor(diff / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);
    if (seconds < 60) {
        return 'just now';
    }
    if (minutes < 60) {
        return `${String(minutes)}m ago`;
    }
    if (hours < 24) {
        return `${String(hours)}h ago`;
    }
    if (days < 7) {
        return `${String(days)}d ago`;
    }
    return new Date(timestamp).toLocaleDateString();
};

export const AmbientGlows = (): ReactElement => (
    <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
        <div
            className="absolute size-[500px] rounded-full blur-3xl opacity-[0.07] -top-20 left-1/4 motion-safe:animate-pulse"
            style={{ background: 'var(--color-accent-orange)', animationDuration: '7s' }}
        />
        <div
            className="absolute size-80 rounded-full blur-3xl opacity-[0.04] bottom-16 right-16 motion-safe:animate-pulse"
            style={{ background: 'var(--color-accent-lavender)', animationDuration: '10s', animationDelay: '3s' }}
        />
        <div
            className="absolute size-56 rounded-full blur-3xl opacity-[0.03] top-1/2 left-8 motion-safe:animate-pulse"
            style={{ background: 'var(--color-accent-cyan)', animationDuration: '13s', animationDelay: '6s' }}
        />
    </div>
);

export const LogoBlock = (): ReactElement => (
    <Stack align="center" gap={3}>
        <div className="relative">
            <div className="absolute inset-0 rounded-full bg-[var(--color-accent-orange)]/20 blur-2xl scale-[2]" />
            <SourdawLogo className="relative h-24 drop-shadow-[0_6px_24px_rgba(217,119,6,0.45)]" />
        </div>
        <div className="text-center">
            <h1 className="text-3xl font-bold tracking-tight bg-gradient-to-r from-[var(--color-accent-orange)] via-amber-300 to-[var(--color-accent-peach)] bg-clip-text text-transparent">
                Sourdaw
            </h1>
            <p className="mt-1 text-sm text-white/55 italic">{randomTagline}</p>
        </div>
    </Stack>
);

type ActionCardProps = {
    id: string;
    label: string;
    sub: string;
    icon: ReactElement;
    colorVar: string;
    primary?: boolean;
    onClick: () => void;
};

type ActionCardStyle = CSSProperties & { '--card-color': string };

export const ActionCard = ({
    id,
    label,
    sub,
    icon,
    colorVar,
    primary = false,
    onClick,
}: ActionCardProps): ReactElement => {
    const cardStyle: ActionCardStyle = { '--card-color': `var(${colorVar})` };
    return (
        <Button
            variant="bare"
            size="bare"
            type="button"
            id={id}
            className={cn(
                'group flex w-full items-center rounded-xl border p-4 transition-all duration-200 cursor-pointer',
                primary
                    ? 'justify-start gap-4 border-[var(--color-accent-orange)]/35 bg-[var(--color-accent-orange)]/10 text-left'
                    : 'flex-col gap-2.5 border-white/[0.07] bg-white/[0.03] text-center'
            )}
            style={cardStyle}
            onClick={onClick}
            onMouseEnter={(e) => {
                e.currentTarget.style.background = `color-mix(in srgb, var(${colorVar}) 10%, transparent)`;
                e.currentTarget.style.borderColor = `color-mix(in srgb, var(${colorVar}) 35%, transparent)`;
            }}
            onMouseLeave={(e) => {
                e.currentTarget.style.background = '';
                e.currentTarget.style.borderColor = '';
            }}
        >
            <Row
                justify="center"
                className="size-10 shrink-0 rounded-xl transition-all duration-200"
                style={{
                    background: `color-mix(in srgb, var(${colorVar}) 15%, transparent)`,
                    color: `var(${colorVar})`,
                }}
            >
                {icon}
            </Row>
            <div>
                <span
                    className={cn('font-semibold text-white/85 block leading-tight', primary ? 'text-sm' : 'text-xs')}
                >
                    {label}
                </span>
                <span className="text-dense text-white/50 mt-0.5 block">{sub}</span>
            </div>
        </Button>
    );
};

type RecentProjectCardProps = {
    entry: RecentProject;
    onOpen: (entry: RecentProject) => void;
};

export const RecentProjectCard = ({ entry, onOpen }: RecentProjectCardProps): ReactElement => (
    <Button
        variant="bare"
        size="bare"
        type="button"
        aria-label={`Open recent project ${entry.name}`}
        className="shrink-0 flex flex-col items-start gap-1 min-w-[120px] max-w-[160px] p-2.5 rounded-lg border border-white/[0.07] bg-white/[0.03] text-left transition-all duration-200 cursor-pointer hover:bg-white/[0.06] hover:border-white/[0.15]"
        onClick={() => onOpen(entry)}
    >
        <Row gap={1.5} className="w-full">
            <FolderOpen className="size-3 shrink-0 text-[var(--color-accent-orange)]/70" aria-hidden="true" />
            <span className="text-[11px] font-semibold text-white/80 truncate">{entry.name}</span>
        </Row>
        <span className="text-[9px] text-white/35">{formatRelativeTime(entry.updatedAt)}</span>
    </Button>
);
