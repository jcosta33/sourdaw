import { type ReactElement, useLayoutEffect, useState } from 'react';

import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { knobFineDecimals, resolveKnobSteps } from '#/components/daw/knobMath';
import { LatchButton } from '#/components/daw/LatchButton';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { cn } from '#/utils/Styles/cn';

import { type BacteriaRoutingMode } from '../../models/BacteriaPatch';
import { createBacteriaParameterControl } from '../../useCases/bacteriaParamBridge/createBacteriaParameterControl';
import { BAND_COLOUR_CLASS_NAMES, formatLevel } from '../helpers/signalPathLayout';
import { type BacteriaPanelModel } from '../hooks/useBacteriaPanel';

import { type BacteriaBand } from './BacteriaPanelParts';

/** Why a band's solo, and its mute and gain, have no effect right now, or null while they have one. */
function stripReasons(routing: BacteriaRoutingMode, bandIndex: number) {
    if (routing !== 'mid-side') {
        return { solo: null, level: null };
    }
    return { solo: 'No effect in Mid/side', level: bandIndex > 1 ? 'Mid/side uses bands 1 and 2' : null };
}

type BandKeyProps = {
    letter: 'S' | 'M';
    variant: 'solo' | 'mute';
    name: string;
    pressed: boolean;
    reason: string | null;
    onPress: () => void;
};

const BandKey = ({ letter, variant, name, pressed, reason, onPress }: BandKeyProps): ReactElement => (
    <DeviceControlReason reason={reason}>
        {(reasonId) => (
            <LatchButton
                active={pressed}
                variant={variant}
                size="icon"
                aria-label={name}
                aria-pressed={pressed}
                aria-describedby={reasonId}
                onClick={onPress}
            >
                <span className={cn(reason !== null && !pressed && 'text-text-tertiary')}>{letter}</span>
            </LatchButton>
        )}
    </DeviceControlReason>
);

type BandGainProps = {
    deviceId: string;
    bandIndex: number;
    committedValue: number;
    reason: string | null;
};

/** It belongs to the device and band it mounted with, so key it by both. */
function BandGain({ deviceId, bandIndex, committedValue, reason }: BandGainProps): ReactElement {
    const [preview, setPreview] = useState<number>();
    const [control] = useState(() =>
        createBacteriaParameterControl(
            deviceId,
            { id: `band${bandIndex}_gain`, defaultValue: 0, name: `band ${bandIndex + 1} gain` },
            setPreview
        )
    );
    useLayoutEffect(() => control.connect(), [control]);
    const value = preview ?? committedValue;
    const { fineStep } = resolveKnobSteps({ min: -24, max: 24, step: 0.5 });
    const reading = formatLevel(value, knobFineDecimals(fineStep));

    return (
        <div
            className="flex items-center gap-2 pl-1"
            onPointerCancelCapture={control.cancel}
            onLostPointerCaptureCapture={control.cancel}
        >
            <DeviceControlReason reason={reason}>
                {(reasonId) => (
                    <RotaryKnob
                        size="panel-xs"
                        aria-label={`Band ${bandIndex + 1} gain`}
                        aria-valuetext={reading}
                        aria-describedby={reasonId}
                        value={value}
                        onChange={control.change}
                        gestureAuthority={control.gestureAuthority}
                        min={-24}
                        max={24}
                        step={0.5}
                        defaultValue={0}
                        bipolar
                        dimmed={reason !== null}
                        paramId="gain"
                    />
                )}
            </DeviceControlReason>
            <span
                aria-hidden="true"
                style={{ minWidth: '9ch' }}
                className={cn(
                    'font-mono text-[11px] leading-[14px] whitespace-nowrap tabular-nums',
                    reason === null ? 'text-text-primary' : 'text-text-tertiary'
                )}
            >
                {reading}
            </span>
        </div>
    );
}

type BacteriaBandStripProps = { panel: BacteriaPanelModel; bandIndex: number; band: BacteriaBand };

/** One band's solo, mute and gain. */
export const BacteriaBandStrip = ({ panel, bandIndex, band }: BacteriaBandStripProps): ReactElement => {
    const reasons = stripReasons(panel.state.patch.globalRouting, bandIndex);

    return (
        <div
            role="group"
            aria-label={`Band ${bandIndex + 1} level`}
            className={cn('flex h-9 items-center gap-1', BAND_COLOUR_CLASS_NAMES[bandIndex])}
        >
            <BandKey
                letter="S"
                variant="solo"
                name={`Solo band ${bandIndex + 1}`}
                pressed={band.solo}
                reason={reasons.solo}
                onPress={() => panel.choose({ bandIndex, key: 'solo', value: !band.solo })}
            />
            <BandKey
                letter="M"
                variant="mute"
                name={`Mute band ${bandIndex + 1}`}
                pressed={band.mute}
                reason={reasons.level}
                onPress={() => panel.choose({ bandIndex, key: 'mute', value: !band.mute })}
            />
            <BandGain
                key={`${panel.deviceId}:band${bandIndex}`}
                deviceId={panel.deviceId}
                bandIndex={bandIndex}
                committedValue={band.gain}
                reason={reasons.level}
            />
        </div>
    );
};
