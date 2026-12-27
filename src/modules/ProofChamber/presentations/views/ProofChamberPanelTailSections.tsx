import { type ReactElement } from 'react';

import { DawPluginReadoutList } from '#/components/daw/DawPluginReadoutList';
import { DawReadoutRow } from '#/components/daw/DawReadoutRow';
import { Row, Stack } from '#/components/layout';

import { ALGORITHM_LABELS } from '../../models/ProofChamberAlgorithmGating';
import { DecayEqOverlay } from '../components/DecayEqOverlay';
import { ReverbSpectrogram } from '../components/ReverbSpectrogram';

import { formatValue } from './proofChamberPanelModel';
import { ChamberLed, SectionCard, ShimmerStatusLed } from './ProofChamberPanelParts';
import { type ProofChamberPanelModel } from './useProofChamberPanel';

type SectionProps = { panel: ProofChamberPanelModel };

export const ProofChamberTailSection = ({ panel }: SectionProps): ReactElement => (
    <div className="grid min-w-0 content-start gap-2">
        <Stack as="section" aria-label="Tail view" className="proof-chamber-window min-w-0">
            <div className="px-3 py-2 text-[9px] uppercase tracking-[0.24em] text-text-secondary">Tail view</div>
            <div className="relative min-h-32 flex-1 rounded-b-[17px] border-t border-white/6 @[56rem]:min-h-56">
                <ReverbSpectrogram decay={panel.effectiveDecay} damping={panel.effectiveDamping} />
                {panel.decayEqVisible ? (
                    <DecayEqOverlay
                        multipliers={panel.decayEqBandValues}
                        onChange={panel.changeDecayEqBand}
                        disabled={panel.decayEqGate.isInert}
                        width={600}
                        height={120}
                    />
                ) : null}
            </div>
        </Stack>
        <SectionCard title="Quick read" detail={ALGORITHM_LABELS[panel.params.algorithm]}>
            <DawPluginReadoutList>
                <DawReadoutRow
                    label="High cut"
                    value={formatValue(panel.params.highCut, 'Hz')}
                    labelClassName="text-text-secondary"
                    valueClassName="text-text-primary"
                />
                <DawReadoutRow
                    label="Low cut"
                    value={formatValue(panel.params.lowCut, 'Hz')}
                    labelClassName="text-text-secondary"
                    valueClassName="text-text-primary"
                />
                <DawReadoutRow
                    label="Damping"
                    value={formatValue(panel.effectiveDamping, '%')}
                    labelClassName="text-text-secondary"
                    valueClassName="text-text-primary"
                />
                <DawReadoutRow
                    label="Gravity"
                    value={formatValue(panel.params.gravity, 'bipolar')}
                    labelClassName="text-text-secondary"
                    valueClassName="text-text-primary"
                />
            </DawPluginReadoutList>
            <Row wrap gap={1}>
                <ChamberLed>{panel.params.freeze ? 'Freeze on' : 'Freeze off'}</ChamberLed>
                <ShimmerStatusLed active={panel.params.shimmer} gate={panel.shimmerGate} />
            </Row>
        </SectionCard>
    </div>
);
