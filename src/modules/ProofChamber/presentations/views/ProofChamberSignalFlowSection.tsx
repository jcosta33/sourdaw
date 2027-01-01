import { type ReactElement } from 'react';

import { logger } from '#/infra/logger/appLogger';
import { cn } from '#/utils/Styles/cn';

import { decodeImpulseResponse } from '../../useCases/proofChamber/decodeImpulseResponse';
import { IrBrowser } from '../components/IrBrowser';
import { SignalFlowDiagram } from '../components/SignalFlowDiagram';
import { type SignalFlowReadoutItem, computeSignalFlowReadout } from '../components/signalFlowDsp';

import { ChamberGroup, ChamberKnob } from './ProofChamberControls';
import { formatDecayReadout, formatValue } from './proofChamberPanelModel';
import { type ProofChamberPanelModel } from './useProofChamberPanel';

type SectionProps = { panel: ProofChamberPanelModel };

const BAND_SWATCH_STYLE = {
    backgroundColor: 'color-mix(in oklab, var(--color-part-orange) 36%, var(--color-card-floor))',
    boxShadow: 'inset 0 0 0 1px color-mix(in oklab, var(--color-part-orange) 74%, var(--color-card-floor))',
};

function Swatch({ kind }: { kind: SignalFlowReadoutItem['swatch'] }): ReactElement | null {
    if (kind === 'band') {
        return (
            <span
                aria-hidden="true"
                className="mr-1.5 inline-block size-2 self-center rounded-[1px]"
                style={BAND_SWATCH_STYLE}
            />
        );
    }
    if (kind === 'core') {
        return (
            <span
                aria-hidden="true"
                className="mr-1.5 inline-block size-2 self-center rounded-[1px] bg-part-orange"
            />
        );
    }
    return null;
}

export const ProofChamberSignalFlowReadout = ({ panel }: SectionProps): ReactElement => {
    const readout = computeSignalFlowReadout(panel.params);
    return (
        <div className="flex flex-wrap items-baseline gap-x-[22px] text-[11px] text-text-tertiary">
            <b className="font-semibold">{readout.heading}</b>
            {readout.items.map((item) => (
                <span key={item.label} className="inline-flex items-baseline">
                    <Swatch kind={item.swatch} />
                    {item.label}{' '}
                    <span className="ml-[7px] text-xs text-text-primary tabular-nums">{item.value}</span>
                </span>
            ))}
        </div>
    );
};

const FlowGroupDivider = (): ReactElement => (
    <div aria-hidden="true" className="daw-groove-y hidden w-0.5 justify-self-center @[1120px]:block" />
);

const SignalFlowStartGroup = ({ panel }: SectionProps): ReactElement => (
    <ChamberGroup name="Start">
        <div className="mt-2.5 grid h-[91px] grid-cols-3 items-end">
            <ChamberKnob
                size="panel"
                name="Pre-delay"
                valueText={formatValue(panel.params.predelay, 'ms')}
                reason={panel.gateFor('predelay', 'Pre-delay').explanation}
                value={panel.params.predelay}
                onChange={(value) => panel.setParam('predelay', value)}
                min={0}
                max={500}
                step={1}
                defaultValue={15}
            />
            <ChamberKnob
                size="panel"
                name="Size"
                valueText={formatValue(panel.params.size, '%')}
                reason={panel.gateFor('size', 'Size').explanation}
                value={panel.params.size}
                onChange={(value) => panel.setParam('size', value)}
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.75}
            />
            <ChamberKnob
                size="panel"
                name="Early/Late"
                valueText={formatValue(panel.params.earlyLateBalance, '%')}
                reason={panel.gateFor('earlyLateBalance', 'Early/Late').explanation}
                value={panel.params.earlyLateBalance}
                onChange={(value) => panel.setParam('earlyLateBalance', value)}
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.4}
            />
        </div>
    </ChamberGroup>
);

const SignalFlowDiffusersGroup = ({ panel }: SectionProps): ReactElement => (
    <ChamberGroup name="Diffusers">
        <div className="mt-2.5 grid h-[91px] grid-cols-3 items-end">
            <ChamberKnob
                size="panel"
                name="Diffusion"
                valueText={formatValue(panel.params.diffusion, '%')}
                reason={panel.gateFor('diffusion', 'Diffusion').explanation}
                value={panel.params.diffusion}
                onChange={(value) => panel.setParam('diffusion', value)}
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.75}
            />
            <ChamberKnob
                size="panel"
                name="Density"
                valueText={formatValue(panel.params.density, '%')}
                reason={panel.gateFor('density', 'Density').explanation}
                value={panel.params.density}
                onChange={(value) => panel.setParam('density', value)}
                min={0}
                max={1}
                step={0.01}
                defaultValue={1}
            />
            <ChamberKnob
                size="panel"
                name="Gravity"
                valueText={formatValue(panel.params.gravity, 'bipolar')}
                reason={panel.gateFor('gravity', 'Gravity').explanation}
                value={panel.params.gravity}
                onChange={(value) => panel.setParam('gravity', value)}
                min={-1}
                max={1}
                step={0.01}
                defaultValue={0.5}
                bipolar
            />
        </div>
    </ChamberGroup>
);

const SignalFlowFeedbackGroup = ({ panel }: SectionProps): ReactElement => (
    <ChamberGroup name="Feedback">
        <div className="mt-2.5 grid h-[91px] grid-cols-2 items-end">
            <ChamberKnob
                size="panel"
                name="Decay"
                valueText={formatDecayReadout(panel.effectiveDecay, panel.params.algorithm)}
                reason={panel.gateFor('decay', 'Decay').explanation}
                value={panel.effectiveDecay}
                onChange={(value) => panel.setParam('decay', value)}
                min={0}
                max={0.999}
                step={0.001}
                defaultValue={0.5}
                activeRange={panel.decayRange}
            />
            <ChamberKnob
                size="panel"
                name="Damping"
                valueText={formatValue(panel.effectiveDamping, '%')}
                reason={panel.gateFor('damping', 'Damping').explanation}
                value={panel.effectiveDamping}
                onChange={(value) => panel.setParam('damping', value)}
                min={0}
                max={0.999}
                step={0.001}
                defaultValue={0.3}
                activeRange={panel.dampingRange}
            />
        </div>
    </ChamberGroup>
);

const SignalFlowKnobs = ({ panel }: SectionProps): ReactElement => (
    <>
        <SignalFlowStartGroup panel={panel} />
        <FlowGroupDivider />
        <SignalFlowDiffusersGroup panel={panel} />
        <FlowGroupDivider />
        <SignalFlowFeedbackGroup panel={panel} />
        <FlowGroupDivider />
    </>
);

export const ProofChamberSignalFlow = ({ panel }: SectionProps): ReactElement => {
    const isActive = panel.view === 'signal-flow';
    return (
        <div className="min-w-0">
            <SignalFlowDiagram params={panel.params} isActive={isActive} />
            <div className="@container mt-[18px]">
                <div
                    className={cn(
                        'grid grid-cols-[minmax(0,326px)] justify-center gap-x-6 gap-y-[18px]',
                        '@[608px]:grid-cols-[repeat(2,minmax(0,326px))]',
                        '@[1120px]:grid-cols-[228px_minmax(0,38px)_228px_minmax(0,38px)_152px_minmax(0,38px)_minmax(0,446px)]',
                        '@[1120px]:gap-x-0'
                    )}
                >
                    {isActive ? <SignalFlowKnobs panel={panel} /> : null}
                    <IrBrowser
                        onFileDrop={decodeImpulseResponse}
                        onIrLoaded={(data, channels) => {
                            logger.info(`[ProofChamber] IR loaded: ${data.length} samples, ${channels}ch`);
                        }}
                    />
                </div>
            </div>
        </div>
    );
};
