import { type ReactElement, useState } from 'react';

import { Button } from '#/components/ui/button';

import { BUILTIN_PIANO_MODELS } from '../../models/GrandBouleMorphState';
import { GrandBoulePianoKnob } from '../components/GrandBoulePianoKnob';
import {
    formatDamperLiftReadout,
    formatLayerBalance,
    formatMorphMixReadout,
} from '../helpers/grandBoulePianoControlsModel';

import { type GrandBoulePanelModel } from './useGrandBoulePanel';

type ColumnSectionProps = {
    panel: GrandBoulePanelModel;
};

const VoicingGroup = ({ panel }: ColumnSectionProps): ReactElement => {
    const morphOffTitle = panel.morph.enabled ? undefined : 'Morph is off.';
    const morphDisabled = !panel.morph.enabled || undefined;

    return (
        <section className="grand-boule-grp grand-boule-grp-a" aria-label="Voicing">
            <h2>Voicing</h2>
            <div className="mb-3 grid grid-cols-[120px_120px]">
                <div>
                    <div className="grand-boule-cap mb-1">Piano A</div>
                    <div className="grand-boule-pickone" role="radiogroup" aria-label="Piano A">
                        {BUILTIN_PIANO_MODELS.map((model) => (
                            <button
                                key={model.id}
                                type="button"
                                role="radio"
                                aria-checked={panel.morph.modelA === model.id}
                                onClick={() => panel.actions.setMorphModel('modelA', model.id)}
                            >
                                {model.name}
                            </button>
                        ))}
                    </div>
                </div>
                <div>
                    <div className="grand-boule-cap mb-1">Piano B</div>
                    <div
                        className="grand-boule-pickone"
                        role="radiogroup"
                        aria-label="Piano B"
                        aria-disabled={morphDisabled}
                        title={morphOffTitle}
                    >
                        {BUILTIN_PIANO_MODELS.map((model) => (
                            <button
                                key={model.id}
                                type="button"
                                role="radio"
                                aria-checked={panel.morph.modelB === model.id}
                                onClick={() => panel.actions.setMorphModel('modelB', model.id)}
                            >
                                {model.name}
                            </button>
                        ))}
                    </div>
                </div>
            </div>
            <div className="grid grid-cols-[76px_82px_82px] items-end">
                <div className="grand-boule-kk">
                    <Button
                        type="button"
                        size="panel"
                        aria-pressed={panel.morph.enabled}
                        className="mb-[14px] w-[72px]"
                        onClick={() => panel.actions.setMorphEnabled(!panel.morph.enabled)}
                    >
                        Morph
                    </Button>
                    <span className="grand-boule-cap mt-[7px]">Mix of A and B</span>
                    <span className="grand-boule-val">{formatMorphMixReadout(panel.morph)}</span>
                </div>
                <GrandBoulePianoKnob
                    value={panel.morph.morphPosition}
                    onChange={panel.actions.setMorphPosition}
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={0}
                    label="Morph"
                    readout={`${Math.round(panel.morph.morphPosition * 100)}%`}
                    arcColor="var(--gb-dev)"
                    dead={!panel.morph.enabled}
                    deadTitle={morphOffTitle}
                />
                <GrandBoulePianoKnob
                    value={panel.morph.layerBalance}
                    onChange={panel.actions.setMorphBalance}
                    min={-1}
                    max={1}
                    step={0.01}
                    defaultValue={0}
                    bipolar
                    label="Balance"
                    readout={formatLayerBalance(panel.morph.layerBalance)}
                    arcColor="var(--gb-dev)"
                    dead={!panel.morph.enabled}
                    deadTitle={morphOffTitle}
                />
            </div>
        </section>
    );
};

const TouchGroup = ({ panel }: ColumnSectionProps): ReactElement => {
    const [turningCurve, setTurningCurve] = useState(false);
    let curveReadout = panel.velocityReadout;
    if (turningCurve) {
        curveReadout = panel.parameters.velocityCurve.toFixed(2);
    }

    return (
        <section className="grand-boule-grp grand-boule-grp-b" aria-label="Touch">
            <h2>Touch</h2>
            <div className="grid grid-cols-[120px_120px]">
                <GrandBoulePianoKnob
                    big
                    value={panel.config.attackBite}
                    onChange={panel.actions.setAttackBite}
                    min={0}
                    max={2}
                    step={0.01}
                    defaultValue={1}
                    label="Bite"
                    readout={`${Math.round(panel.config.attackBite * 100)}%`}
                    arcColor="var(--gb-felt)"
                />
                <GrandBoulePianoKnob
                    big
                    value={panel.parameters.velocityCurve}
                    onChange={(value, isTransient) => {
                        setTurningCurve(isTransient === true);
                        panel.actions.setVelocityCurve(value, isTransient);
                    }}
                    min={0.5}
                    max={2}
                    step={0.05}
                    defaultValue={1}
                    arcOrigin={1}
                    label="Curve"
                    readout={curveReadout}
                    arcColor="var(--gb-felt)"
                />
            </div>
        </section>
    );
};

const PedalsGroup = ({ panel }: ColumnSectionProps): ReactElement => (
    <section className="grand-boule-grp grand-boule-grp-b" aria-label="Pedals">
        <h2>Pedals</h2>
        <div className="grid grid-cols-[120px_120px]">
            <GrandBoulePianoKnob
                big
                value={panel.pedals.sustain}
                onChange={panel.actions.setSustain}
                min={0}
                max={1}
                step={0.01}
                defaultValue={0}
                label="Sustain"
                readout={`${Math.round(panel.pedals.sustain * 100)}%`}
                arcColor="var(--gb-brass)"
            />
            <div className="grand-boule-side">
                <div className="grid h-[78px] w-[112px] content-center gap-2">
                    <Button
                        type="button"
                        size="panel"
                        fullWidth
                        aria-pressed={panel.pedals.unaCorda}
                        onClick={() => panel.actions.setUnaCorda(!panel.pedals.unaCorda)}
                    >
                        Una corda
                    </Button>
                    <Button
                        type="button"
                        size="panel"
                        fullWidth
                        aria-pressed={panel.pedals.sostenuto}
                        onClick={() => panel.actions.setSostenuto(!panel.pedals.sostenuto)}
                    >
                        Sostenuto
                    </Button>
                </div>
                <span className="grand-boule-cap mt-[7px]">Dampers</span>
                <span className="grand-boule-val">
                    {formatDamperLiftReadout(panel.pedals.sustain, panel.midiCalibration.sustainThreshold)}
                </span>
            </div>
        </div>
    </section>
);

export const GrandBoulePianoLeftColumn = ({ panel }: ColumnSectionProps): ReactElement => (
    <div className="grand-boule-col grand-boule-col-left">
        <VoicingGroup panel={panel} />
        <div className="grand-boule-hr" />
        <TouchGroup panel={panel} />
        <div className="grand-boule-hr" />
        <PedalsGroup panel={panel} />
    </div>
);
