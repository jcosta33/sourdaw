import { type ReactElement, useId } from 'react';

import { keepFocusInDeviceWindow } from '#/utils/UI/keepFocusInDeviceWindow';

import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import { OVERSAMPLING_FACTORS, type GlutenPatch, type GlutenTopology } from '../../models/GlutenPatch';
import { setGlutenParamWithAudio } from '../../useCases/glutenParamBridge/setGlutenParamWithAudio';
import { GlutenDividedGroup, GlutenDividedRow } from '../components/GlutenDividedRow';
import { GlutenKeyPlace, GlutenKnobCell } from '../components/GlutenKnobCell';
import { GlutenPickOne } from '../components/GlutenPickOne';
import { formatSpokenMilliseconds, formatValue } from '../helpers/formatGlutenValue';
import { characterStagesFor, gateFor } from '../helpers/glutenPanelGates';
import { TOPOLOGY_META } from '../helpers/glutenTypeAndStyle';

import { GlutenDiodeControls } from './GlutenDiodeControls';
import { GlutenFetControls } from './GlutenFetControls';
import { GlutenKnob } from './GlutenKnob';
import { GlutenOptoControls } from './GlutenOptoControls';
import { GlutenVcaControls } from './GlutenVcaControls';

// The height of a small knob with its name and value, so that every group ends on one edge. A group wider than
// the column wraps inside itself rather than being cut off.
const LINE_CLASS_NAME = 'flex min-h-[73px] flex-wrap items-start gap-x-1 gap-y-3.5';

const CHARACTER_CONTROLS: Record<GlutenTopology, (props: { deviceId: string; patch: GlutenPatch }) => ReactElement> = {
    vca: GlutenVcaControls,
    opto: GlutenOptoControls,
    fet: GlutenFetControls,
    diode: GlutenDiodeControls,
};

const OVERSAMPLING_OPTIONS = OVERSAMPLING_FACTORS.map((factor) => ({ value: factor, label: `${factor}×` }));

/** How finely the audio is worked, how far ahead the detector looks and each running type's own controls. */
export const GlutenAdvancedStrip = ({ deviceId, patch }: { deviceId: string; patch: GlutenPatch }): ReactElement => {
    const stages = characterStagesFor(patch);
    const headingBaseId = useId();

    return (
        <GlutenDividedRow>
            <GlutenDividedGroup className={LINE_CLASS_NAME}>
                <div className="flex flex-col items-center">
                    <GlutenKeyPlace>
                        <GlutenPickOne
                            name="Oversampling"
                            options={OVERSAMPLING_OPTIONS}
                            chosen={patch.oversampling}
                            onChoose={(factor) =>
                                setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.oversampling, factor)
                            }
                            gate={gateFor(patch, GLUTEN_PARAM_IDS.oversampling, 'Oversampling')}
                        />
                    </GlutenKeyPlace>
                    {/* On one line with the knobs' names. The keys' group already says it. */}
                    <span aria-hidden="true" className="mt-3 text-[11px] leading-[13px] text-text-tertiary">
                        Oversampling
                    </span>
                </div>
                <GlutenKnobCell>
                    <GlutenKnob
                        deviceId={deviceId}
                        param={GLUTEN_PARAM_IDS.lookahead}
                        size="panel-sm"
                        name="Look"
                        value={patch.lookahead}
                        valueText={formatValue(patch.lookahead, 'ms')}
                        spokenText={formatSpokenMilliseconds(patch.lookahead)}
                        min={0}
                        max={20}
                        step={0.5}
                        defaultValue={0}
                        gate={gateFor(patch, GLUTEN_PARAM_IDS.lookahead, 'Look')}
                    />
                </GlutenKnobCell>
            </GlutenDividedGroup>
            <GlutenDividedGroup>
                <section aria-label="Character">
                    <GlutenDividedRow>
                        {stages.map((topology) => {
                            const Controls = CHARACTER_CONTROLS[topology];
                            const label = TOPOLOGY_META[topology].label;
                            const role = topology === patch.topology ? 'Primary' : 'Stage two';
                            // With one stage its controls need no heading.
                            const heading = stages.length > 1 ? `${role} — ${label}` : null;

                            const headingId = `${headingBaseId}-${topology}`;
                            const groupName = heading === null ? { name: label } : { labelledBy: headingId };

                            return (
                                <GlutenDividedGroup key={topology} {...groupName}>
                                    {heading === null ? null : (
                                        <div
                                            id={headingId}
                                            className="mb-1.5 text-[11px] leading-[13px] text-text-tertiary"
                                        >
                                            {heading}
                                        </div>
                                    )}
                                    {/* A type that stops running takes its controls with it. */}
                                    <div ref={keepFocusInDeviceWindow} className={LINE_CLASS_NAME}>
                                        <Controls deviceId={deviceId} patch={patch} />
                                    </div>
                                </GlutenDividedGroup>
                            );
                        })}
                    </GlutenDividedRow>
                </section>
            </GlutenDividedGroup>
        </GlutenDividedRow>
    );
};
