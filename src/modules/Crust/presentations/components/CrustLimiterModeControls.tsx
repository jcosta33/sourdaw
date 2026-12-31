import { type ReactElement, useId } from 'react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { Row } from '#/components/layout';

import { CRUST_PARAM_IDS } from '../../models/CrustParamIds';
import { type CrustPatch } from '../../models/CrustPatch';

type Setter = (key: 'algorithm', value: CrustPatch['algorithm']) => void;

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
        </section>
    );
};
