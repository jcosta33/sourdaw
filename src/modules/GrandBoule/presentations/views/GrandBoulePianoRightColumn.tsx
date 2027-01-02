import { type ReactElement } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';

import { GrandBoulePianoKnob } from '../components/GrandBoulePianoKnob';
import { GrandBouleTuningScreen } from '../components/GrandBouleTuningScreen';
import { formatRadiationHighBandDb, formatTemperamentRange } from '../helpers/grandBoulePianoControlsModel';

import { MICROPHONE_POSITIONS, TEMPERAMENT_OPTIONS } from './grandBoulePanelModel';
import { type GrandBoulePanelModel } from './useGrandBoulePanel';

type ColumnSectionProps = {
    panel: GrandBoulePanelModel;
};

const TuningGroup = ({ panel }: ColumnSectionProps): ReactElement => (
    <section className="grand-boule-grp grand-boule-grp-a" aria-label="Tuning">
        <h2>Tuning</h2>
        <div className="mb-3">
            <GrandBouleTuningScreen stretchAmount={panel.config.stretchAmount} temperament={panel.temperament} />
        </div>
        <div className="grid grid-cols-[112px_128px]">
            <GrandBoulePianoKnob
                value={panel.config.stretchAmount}
                onChange={panel.actions.setStretch}
                min={0}
                max={2}
                step={0.01}
                defaultValue={1}
                arcOrigin={1}
                label="Stretch"
                readout={`${Math.round(panel.config.stretchAmount * 100)}%`}
                arcColor="var(--gb-dev)"
            />
            <div className="grand-boule-side">
                <div className="grid h-[56px] items-center">
                    <DawCompactSelect
                        size="panel"
                        aria-label="Temperament"
                        className="w-[128px]"
                        value={panel.temperament}
                        onChange={(event) => {
                            const value = Number(event.currentTarget.value);
                            const option = TEMPERAMENT_OPTIONS.find((candidate) => candidate.value === value);
                            if (option) {
                                panel.actions.setTemperament(option.value);
                            }
                        }}
                    >
                        {TEMPERAMENT_OPTIONS.map(({ value, label }) => (
                            <option key={value} value={value}>
                                {label}
                            </option>
                        ))}
                    </DawCompactSelect>
                </div>
                <span className="grand-boule-cap mt-[7px]">Temperament</span>
                <span className="grand-boule-val">{formatTemperamentRange(panel.temperament)}</span>
            </div>
        </div>
    </section>
);

const LidAndMicrophoneGroup = ({ panel }: ColumnSectionProps): ReactElement => (
    <section className="grand-boule-grp grand-boule-grp-b" aria-label="Lid and microphone">
        <h2>Lid and microphone</h2>
        <div className="grid grid-cols-[120px_120px]">
            <GrandBoulePianoKnob
                big
                value={panel.config.lidPosition}
                onChange={panel.actions.setLidPosition}
                min={0}
                max={1}
                step={0.01}
                defaultValue={1}
                label="Lid"
                readout={`${Math.round(panel.config.lidPosition * 100)}% open`}
                arcColor="var(--gb-steel)"
            />
            <div className="grand-boule-side">
                <div className="grid h-[78px] content-center pl-[10px]">
                    <div className="grand-boule-pickone" role="radiogroup" aria-label="Microphone">
                        {MICROPHONE_POSITIONS.map((position) => (
                            <button
                                key={position.value}
                                type="button"
                                role="radio"
                                aria-checked={panel.config.micPosition === position.value}
                                onClick={() => panel.actions.setMicPosition(position.value)}
                            >
                                {position.label}
                            </button>
                        ))}
                    </div>
                </div>
                <span className="grand-boule-cap mt-[7px] pl-[10px]">Above 2.5 kHz</span>
                <span className="grand-boule-val pl-[10px]">
                    {formatRadiationHighBandDb(panel.config.lidPosition, panel.config.micPosition)}
                </span>
            </div>
        </div>
    </section>
);

const MixGroup = ({ panel }: ColumnSectionProps): ReactElement => (
    <section className="grand-boule-grp grand-boule-grp-b" aria-label="Mix">
        <h2>Mix</h2>
        <div className="grid h-[113px] grid-cols-[70px_78px_92px] items-end">
            <GrandBoulePianoKnob
                value={panel.config.soundboardSend}
                onChange={panel.actions.setSoundboardSend}
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.6}
                label="Board"
                readout={`${Math.round(panel.config.soundboardSend * 100)}%`}
                arcColor="var(--gb-dev)"
            />
            <GrandBoulePianoKnob
                value={panel.config.sympatheticSend}
                onChange={panel.actions.setSympatheticSend}
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.25}
                label="Sympathetic"
                readout={`${Math.round(panel.config.sympatheticSend * 100)}%`}
                arcColor="var(--gb-brass)"
            />
            <GrandBoulePianoKnob
                big
                value={panel.config.masterGain}
                onChange={panel.actions.setMasterGain}
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.1}
                label="Master"
                readout={`${Math.round(panel.config.masterGain * 100)}%`}
                arcColor="var(--gb-dev)"
            />
        </div>
    </section>
);

export const GrandBoulePianoRightColumn = ({ panel }: ColumnSectionProps): ReactElement => (
    <div className="grand-boule-col grand-boule-col-right">
        <TuningGroup panel={panel} />
        <div className="grand-boule-hr" />
        <LidAndMicrophoneGroup panel={panel} />
        <div className="grand-boule-hr" />
        <MixGroup panel={panel} />
    </div>
);
