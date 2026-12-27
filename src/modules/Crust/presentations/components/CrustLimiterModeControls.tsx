import { type ReactElement, useId } from 'react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { CRUST_PARAM_IDS } from '../../models/CrustParamIds';
import { type CrustPatch } from '../../models/CrustPatch';

type Setter = <TKey extends 'style' | 'algorithm'>(key: TKey, value: CrustPatch[TKey]) => void;

const ALGORITHMS = [
    { id: 'transparent', label: 'Transparent', desc: 'Clean ceiling, no color' },
    { id: 'punchy', label: 'Punchy', desc: 'Snap & edge, rhythm' },
    { id: 'dynamic', label: 'Dynamic', desc: 'Enhances transients' },
    { id: 'allround', label: 'Allround', desc: 'Balanced loudness' },
    { id: 'aggressive', label: 'Aggressive', desc: 'Pushes hard' },
    { id: 'bus', label: 'Bus', desc: 'Glue and pump' },
    { id: 'safe', label: 'Safe', desc: 'Zero distortion' },
    { id: 'wall', label: 'Wall', desc: 'Max ceiling' },
] as const;

const STYLES = [
    { id: 'transparent' as const, label: 'TRANSPARENT', sub: 'Preserves dynamics for any mix' },
    { id: 'punchy' as const, label: 'PUNCHY', sub: 'Snap & punch for rhythmic mixes' },
    { id: 'loud' as const, label: 'LOUD', sub: 'Maximum loudness' },
];

const StyleTile = ({
    active,
    label,
    subtitle,
    onClick,
}: {
    active: boolean;
    label: string;
    subtitle: string;
    onClick: () => void;
}): ReactElement => (
    <Button
        variant="bare"
        size="bare"
        type="button"
        className={cn(
            'flex w-fit max-w-36 flex-col items-center justify-start whitespace-normal rounded-md border border-l-[3px] px-1.5 py-1.5 text-center transition-colors',
            active
                ? 'border-[var(--color-accent-cyan)]/45 bg-white/[0.045] text-foreground shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]'
                : 'border-white/8 bg-black/20 text-foreground hover:border-white/14'
        )}
        onClick={onClick}
        aria-pressed={active}
        aria-label={`Style ${label}`}
    >
        <span className="max-w-full text-caption font-semibold leading-tight">{label}</span>
        <span className="mt-1 max-w-full break-words text-micro leading-snug text-foreground">{subtitle}</span>
    </Button>
);

export const CrustLimiterModeControls = ({
    patch,
    setParam,
}: {
    patch: CrustPatch;
    setParam: Setter;
}): ReactElement => {
    const headingId = useId();
    return (
        <section className="crust-window min-w-0 p-2" aria-labelledby={headingId}>
            <h2 id={headingId} className="mb-1.5 text-caption font-semibold text-muted-foreground">
                Limiter controls
            </h2>
            <Stack gap={2}>
                <div role="group" aria-label="Limiter style">
                    <div className="mb-1.5 text-micro font-semibold text-muted-foreground uppercase tracking-widest">
                        Style
                    </div>
                    <Row align="stretch" wrap gap={1.5}>
                        {STYLES.map((style) => (
                            <StyleTile
                                key={style.id}
                                active={patch.style === style.id}
                                label={style.label}
                                subtitle={style.sub}
                                onClick={() => setParam(CRUST_PARAM_IDS.style, style.id)}
                            />
                        ))}
                    </Row>
                </div>
                <div role="group" aria-label="Limiter algorithm">
                    <div className="mb-1.5 text-micro font-semibold text-muted-foreground uppercase tracking-widest">
                        Algorithm
                    </div>
                    <Row align="stretch" wrap gap={1}>
                        {ALGORITHMS.map((a) => (
                            <DawPluginChip
                                key={a.id}
                                choice
                                active={patch.algorithm === a.id}
                                tone="steel"
                                size="sm"
                                className="min-h-8"
                                onClick={() => setParam(CRUST_PARAM_IDS.algorithm, a.id)}
                            >
                                {a.label}
                            </DawPluginChip>
                        ))}
                    </Row>
                    <div className="text-micro text-muted-foreground mt-0.5 min-h-[10px]">
                        {ALGORITHMS.find((a) => a.id === patch.algorithm)?.desc ?? ''}
                    </div>
                </div>
            </Stack>
        </section>
    );
};
