import { type ReactElement } from 'react';

import { Button } from '#/components/ui/button';

import { CRUST_PARAM_IDS } from '../../models/CrustParamIds';
import { type CrustPatch } from '../../models/CrustPatch';
import { CRUST_HEADING_CLASS_NAME } from '../helpers/crustHeadingClassName';

import { CrustKnob, type CrustKnobGestures, type CrustSetParam } from './CrustKnob';

type DetectorProps = { patch: CrustPatch; setParam: CrustSetParam; gestures: CrustKnobGestures };

const HIGH_PASS_OFF = 'Turn High-pass on first';

const COLUMNS_CLASS_NAME = 'grid grid-cols-[87px_105px_96px]';

const percentText = (value: number): string => `${Math.round(value)}%`;

const DetectorKnobs = ({ patch, setParam, gestures }: DetectorProps): ReactElement => (
    <div className={`${COLUMNS_CLASS_NAME} row-start-3`}>
        <div className="justify-self-start">
            <CrustKnob
                param={CRUST_PARAM_IDS.channelLinkTransient}
                name="Link transients"
                value={patch.channelLinkTransient}
                valueText={percentText(patch.channelLinkTransient)}
                min={0}
                max={100}
                step={1}
                fineStep={1}
                defaultValue={100}
                typedEntry
                setParam={setParam}
                gestures={gestures}
            />
        </div>
        <div className="justify-self-center">
            <CrustKnob
                param={CRUST_PARAM_IDS.channelLinkRelease}
                name="Link release"
                value={patch.channelLinkRelease}
                valueText={percentText(patch.channelLinkRelease)}
                min={0}
                max={100}
                step={1}
                fineStep={1}
                defaultValue={100}
                typedEntry
                setParam={setParam}
                gestures={gestures}
            />
        </div>
        <div className="justify-self-center">
            <CrustKnob
                param={CRUST_PARAM_IDS.scHpfFreq}
                name="Frequency"
                value={patch.scHpfFreq}
                valueText={`${Math.round(patch.scHpfFreq)} Hz`}
                spokenText={`${Number(patch.scHpfFreq.toFixed(1))} Hz`}
                min={20}
                max={200}
                step={1}
                defaultValue={60}
                deadReason={patch.scHpfEnabled ? null : HIGH_PASS_OFF}
                setParam={setParam}
                gestures={gestures}
            />
        </div>
    </div>
);

/** What the limiter listens to: how far the two channels share a catch, and the high-pass on its ear. */
export const CrustDetectorSection = ({ patch, setParam, gestures }: DetectorProps): ReactElement => (
    <div
        role="group"
        aria-label="Detector"
        className="grid grid-rows-[28px_25px_91px] [--part-color:var(--color-part-indigo)]"
    >
        <div className={`${COLUMNS_CLASS_NAME} items-center`}>
            <h2 className={`col-span-2 ${CRUST_HEADING_CLASS_NAME}`}>Detector</h2>
            <Button
                type="button"
                size="panel"
                className="w-24 justify-self-center px-0"
                aria-pressed={patch.scHpfEnabled}
                onClick={() => setParam(CRUST_PARAM_IDS.scHpfEnabled, !patch.scHpfEnabled)}
            >
                High-pass
            </Button>
        </div>
        <DetectorKnobs patch={patch} setParam={setParam} gestures={gestures} />
    </div>
);
