import { type ComponentPropsWithoutRef, type ReactElement } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawPluginToggle } from '#/components/daw/DawPluginToggle';
import { BipolarSlider } from '#/components/ui/bipolar-slider';
import { quantiseDeviceParameterValue } from '#/modules/Arrangement/useCases';
import { MidiLearnRotaryKnob as RotaryKnob } from '#/modules/ControlSurface/presentations/views';

import { type DeviceParameterView as DeviceParameter } from '../../../../models/PluginDescriptorViewTypes';
import { type Device } from '../../../../models/TrackViewTypes';
import { type useDeviceParameterGesture } from '../../../hooks/useDeviceParameterGesture';

import {
    type ParameterRangeMapping,
    buildParameterRangeMapping,
    formatDeviceParameterDisplay,
    knobSizeForName,
} from './deviceParameterValueModel';
import { type DeviceDropTarget } from './useDeviceParameterDropTarget';

export type DeviceParameterValueControlProps = {
    param: DeviceParameter;
    device: Device;
    trackId: string;
    value: number;
    gestureOwner: number | undefined;
    startGesture: ReturnType<typeof useDeviceParameterGesture>['startGesture'];
    isGestureCurrent: (token: string | number) => boolean;
    handleKnobChange: (nextValue: number, isTransient?: boolean, recordingSample?: boolean) => void;
    commitParameterValue: (selectedValue: number) => void;
    dropTarget: DeviceDropTarget;
};

const BooleanParameterControl = ({
    param,
    device,
    value,
    commitParameterValue,
}: DeviceParameterValueControlProps): ReactElement => {
    const checked = quantiseDeviceParameterValue({ deviceType: device.type, paramId: param.id, value }) === 1;
    return (
        <DawPluginToggle
            pressed={checked}
            onClick={() => commitParameterValue(checked ? 0 : 1)}
            role="switch"
            aria-label={param.name}
            aria-checked={checked}
            // A switch exposes aria-checked, not toggle-button aria-pressed.
            aria-pressed={undefined}
        />
    );
};

type LegalSetParameterControlProps = DeviceParameterValueControlProps & { legalValues: readonly number[] };

const LegalSetParameterControl = ({
    param,
    device,
    value,
    commitParameterValue,
    legalValues,
}: LegalSetParameterControlProps): ReactElement => {
    const memberInForce = quantiseDeviceParameterValue({
        deviceType: device.type,
        paramId: param.id,
        value,
    });
    return (
        <DawCompactSelect
            title={`${memberInForce}${param.unit}`}
            className="w-full min-w-0 truncate focus-visible:ring-ring"
            // Shown at the member actually in force, not the raw stored
            // number: a project saved before the set was declared, or a
            // MIDI CC scaled across the range, can hold a value between
            // two members, and the select would otherwise show the wrong
            // one while the engine ran another. Asked of the delivery
            // law rather than resolved here — a control that works out
            // "which member is this" for itself is how the readout and
            // the DSP come to disagree again.
            value={memberInForce}
            onChange={(event) => commitParameterValue(Number(event.target.value))}
            aria-label={param.name}
        >
            {legalValues.map((legal) => (
                <option key={legal} value={legal}>
                    {`${legal}${param.unit}`}
                </option>
            ))}
        </DawCompactSelect>
    );
};

type ChoiceParameterControlProps = DeviceParameterValueControlProps & { choices: string[] };

const ChoiceParameterControl = ({
    param,
    device,
    value,
    commitParameterValue,
    choices,
}: ChoiceParameterControlProps): ReactElement => {
    const delivered = quantiseDeviceParameterValue({ deviceType: device.type, paramId: param.id, value });
    const selected = Math.round(delivered);
    return (
        <DawCompactSelect
            title={choices[selected]}
            className="w-full min-w-0 truncate focus-visible:ring-ring"
            value={selected}
            onChange={(event) => commitParameterValue(Number(event.target.value))}
            aria-label={param.name}
        >
            {choices.map((label, index) => (
                <option key={label} value={index}>
                    {label}
                </option>
            ))}
        </DawCompactSelect>
    );
};

type RangeMappingControlProps = DeviceParameterValueControlProps & { mapping: ParameterRangeMapping };

const SliderValueControl = ({ param, value, mapping, startGesture }: RangeMappingControlProps): ReactElement => {
    const display = formatDeviceParameterDisplay(value, param);
    return (
        <div
            className="w-full"
            onPointerDownCapture={() => startGesture()}
            onKeyDownCapture={(event) => {
                if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Enter'].includes(event.key)) {
                    startGesture();
                }
            }}
        >
            <BipolarSlider
                value={mapping.mappedValue}
                onValueChange={(nextValue) =>
                    mapping.applyValue(nextValue, { isTransient: true, recordingSample: true })
                }
                onValueCommit={(nextValue) =>
                    mapping.applyValue(nextValue, { isTransient: false, recordingSample: false })
                }
                min={mapping.min}
                max={mapping.max}
                step={mapping.mappedStep}
                defaultValue={mapping.mappedDefaultValue}
                aria-label={param.name}
                aria-valuetext={display.unit ? `${display.value} ${display.unit}` : display.value}
                showValue={false}
            />
        </div>
    );
};

const knobDropTargetProps = (param: DeviceParameter, dropTarget: DeviceDropTarget): ComponentPropsWithoutRef<'div'> => {
    if (!param.automatable) {
        return {};
    }
    return {
        role: 'region',
        'aria-label': `Modulation target for ${param.name}`,
        onDragEnter: dropTarget.handleDragEnter,
        onDragOver: dropTarget.handleDragOver,
        onDragLeave: dropTarget.handleDragLeave,
        onDrop: dropTarget.handleDrop,
    };
};

const KnobValueControl = ({
    param,
    device,
    trackId,
    mapping,
    gestureOwner,
    startGesture,
    isGestureCurrent,
    dropTarget,
}: RangeMappingControlProps): ReactElement => (
    <div {...knobDropTargetProps(param, dropTarget)}>
        <RotaryKnob
            paramId={param.id}
            targetType="deviceParam"
            trackId={trackId}
            deviceId={device.id}
            value={mapping.mappedValue}
            onChange={(nextValue, isTransient) =>
                mapping.applyValue(nextValue, { isTransient: isTransient ?? false, recordingSample: true })
            }
            gestureOwner={gestureOwner}
            gestureAuthority={{
                acquire: startGesture,
                isCurrent: isGestureCurrent,
            }}
            min={mapping.min}
            max={mapping.max}
            step={mapping.mappedStep}
            fineStep={mapping.mappedFineStep}
            defaultValue={mapping.mappedDefaultValue}
            aria-label={param.name}
            bipolar={!mapping.isLog && param.minValue < 0 && param.maxValue > 0}
            modulations={dropTarget.displayedModulations.length > 0 ? dropTarget.displayedModulations : undefined}
            size={knobSizeForName(param.name)}
        />
    </div>
);

const RangeParameterControl = (props: DeviceParameterValueControlProps): ReactElement => {
    const mapping = buildParameterRangeMapping({
        param: props.param,
        value: props.value,
        handleKnobChange: props.handleKnobChange,
    });
    if (props.param.unit === 'dB') {
        return <SliderValueControl {...props} mapping={mapping} />;
    }
    return <KnobValueControl {...props} mapping={mapping} />;
};

export const DeviceParameterValueControl = (props: DeviceParameterValueControlProps): ReactElement => {
    const { param } = props;
    if (param.type === 'bool') {
        return <BooleanParameterControl {...props} />;
    }
    // A parameter that declares a legal set is offered as that set and nothing
    // between. A knob would step by 1 over the declared span (`deriveStep`),
    // and for `crust/oversampling` that is 32 positions the engine resolves to
    // 6 — 26 drags that move the readout and render an identical signal.
    const legalValues = param.legalSet?.values;
    if (legalValues !== undefined && legalValues.length > 0) {
        return <LegalSetParameterControl {...props} legalValues={legalValues} />;
    }
    if (param.type === 'choice' && param.choices !== undefined && param.choices.length > 0) {
        return <ChoiceParameterControl {...props} choices={param.choices} />;
    }
    return <RangeParameterControl {...props} />;
};
