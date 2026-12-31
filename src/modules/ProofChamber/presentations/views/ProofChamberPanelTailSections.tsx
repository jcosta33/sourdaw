import { type ReactElement } from 'react';

import { Stack } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { PROOF_CHAMBER_DECAY_EQ_BANDS } from '../../models/ProofChamberState';
import { DECAY_EQ_BAND_LABELS, DecayEqOverlay, MAX_MULT, MIN_MULT } from '../components/DecayEqOverlay';
import { ReverbSpectrogram } from '../components/ReverbSpectrogram';

import { type ProofChamberPanelModel } from './useProofChamberPanel';

type SectionProps = { panel: ProofChamberPanelModel };

const ProofChamberDecayEqBands = ({ panel }: SectionProps): ReactElement => (
    <div className="grid grid-cols-3 gap-x-3 gap-y-1 @[40rem]:grid-cols-6">
        {PROOF_CHAMBER_DECAY_EQ_BANDS.map((band, index) => {
            const label = DECAY_EQ_BAND_LABELS[index];
            if (label === undefined) {
                return null;
            }
            return (
                <label key={band} className="flex min-w-0 items-center gap-1.5 text-xs text-text-secondary">
                    <span className="shrink-0 tabular-nums">
                        {label}: {panel.params[band].toFixed(2)}×
                    </span>
                    <input
                        type="range"
                        aria-label={`Decay EQ ${label}`}
                        aria-describedby={panel.decayEqGate.explanation ? panel.eqExplanationId : undefined}
                        min={MIN_MULT}
                        max={MAX_MULT}
                        step={0.01}
                        value={panel.params[band]}
                        disabled={panel.decayEqGate.isInert}
                        className="min-w-0 flex-1 accent-[var(--color-accent-cyan)] disabled:opacity-45"
                        onChange={(event) => panel.changeDecayEqBand(index, event.currentTarget.valueAsNumber)}
                    />
                </label>
            );
        })}
    </div>
);

export const ProofChamberTailSection = ({ panel }: SectionProps): ReactElement => {
    const explanation = panel.decayEqGate.explanation;

    return (
        <Stack
            as="section"
            aria-label="Tail view"
            aria-describedby={explanation ? panel.eqExplanationId : undefined}
            gap={2}
            className="mt-3 min-h-[276px] min-w-0"
        >
            <div
                className={cn(
                    'daw-screen relative min-h-32 flex-1 overflow-hidden rounded-[3px]',
                    FORCED_EDGE_CLASS_NAME
                )}
            >
                <ReverbSpectrogram decay={panel.effectiveDecay} damping={panel.effectiveDamping} />
                <DecayEqOverlay
                    multipliers={panel.decayEqBandValues}
                    onChange={panel.changeDecayEqBand}
                    disabled={panel.decayEqGate.isInert}
                    width={600}
                    height={120}
                />
            </div>
            {explanation ? (
                <p id={panel.eqExplanationId} className="text-xs leading-normal text-text-secondary">
                    {explanation}
                </p>
            ) : null}
            <ProofChamberDecayEqBands panel={panel} />
        </Stack>
    );
};
