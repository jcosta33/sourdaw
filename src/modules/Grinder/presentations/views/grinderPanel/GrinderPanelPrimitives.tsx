import { type ReactElement } from 'react';

import { RotaryKnob, type RotaryKnobProps } from '#/components/daw/RotaryKnob';
import { Stack } from '#/components/layout';
import { useStore } from '#/infra/store/useStore';

import { type GrinderPatch } from '../../../models/GrinderPatch';
import {
    getGrinderTelemetry,
    type GrinderTelemetry,
    grinderTelemetryStore,
} from '../../../stores/grinderTelemetryStore';
import { useGrinderParameterControl } from '../useGrinderParameterControl';

import { formatValue } from './grinderPanelModel';

type GrinderKnobControl = {
    change: RotaryKnobProps['onChange'];
    gestureAuthority: RotaryKnobProps['gestureAuthority'];
    cancel: () => void;
};

type GrinderKnobProps = {
    deviceId: string;
    value: number;
    param: keyof GrinderPatch;
    label: string;
    min: number;
    max: number;
    step: number;
    defaultValue: number;
    unit?: string;
    control?: GrinderKnobControl;
};

function GrinderKnobFrame({
    value,
    label,
    min,
    max,
    step,
    defaultValue,
    unit,
    control,
}: {
    value: number;
    label: string;
    min: number;
    max: number;
    step: number;
    defaultValue: number;
    unit?: string;
    control: GrinderKnobControl;
}): ReactElement {
    return (
        <Stack
            align="center"
            onPointerCancelCapture={control.cancel}
            onLostPointerCaptureCapture={control.cancel}
            gap={1}
            className="min-w-[72px] rounded-[18px] border border-white/8 bg-[var(--color-bg-panelInset)] px-3 py-3 shadow-[var(--shadow-elevation-inset)]"
        >
            <RotaryKnob
                value={value}
                onChange={control.change}
                gestureAuthority={control.gestureAuthority}
                onGestureCancel={control.cancel}
                min={min}
                max={max}
                step={step}
                defaultValue={defaultValue}
                size="sm"
                aria-label={label}
            />
            <span className="text-dense uppercase tracking-[0.24em] text-[var(--color-accent-amber)]">{label}</span>
            <span className="font-mono text-dense text-text-primary">{formatValue(value, unit)}</span>
        </Stack>
    );
}

function ManagedGrinderKnob({
    deviceId,
    value,
    param,
    label,
    min,
    max,
    step,
    defaultValue,
    unit,
}: Omit<GrinderKnobProps, 'control'>): ReactElement {
    const { preview, control } = useGrinderParameterControl(deviceId, {
        id: param,
        defaultValue,
        name: label,
    });
    return (
        <GrinderKnobFrame
            value={preview ?? value}
            label={label}
            min={min}
            max={max}
            step={step}
            defaultValue={defaultValue}
            unit={unit}
            control={control}
        />
    );
}

export function GrinderKnob({ control, ...props }: GrinderKnobProps): ReactElement {
    if (control) {
        return (
            <GrinderKnobFrame
                value={props.value}
                label={props.label}
                min={props.min}
                max={props.max}
                step={props.step}
                defaultValue={props.defaultValue}
                unit={props.unit}
                control={control}
            />
        );
    }
    return <ManagedGrinderKnob key={`${props.deviceId}:${props.param}`} {...props} />;
}

export function StatusMeter({ label, value, accent }: { label: string; value: number; accent: string }): ReactElement {
    return (
        <Stack gap={1.5} className="grinder-window min-w-[68px] px-2.5 py-2">
            <div className="text-caption uppercase tracking-[0.24em] text-text-primary">{label}</div>
            <div className="h-1.5 overflow-hidden rounded-full bg-white/6">
                <div
                    className="h-full rounded-full transition-all duration-[40ms]"
                    style={{ width: `${Math.max(0, Math.min(100, value * 100))}%`, background: accent }}
                />
            </div>
        </Stack>
    );
}

export function GrinderTelemetryMeter({
    deviceId,
    label,
    telemetryKey,
    accent,
    transform = (value1) => value1,
}: {
    deviceId: string;
    label: string;
    telemetryKey: keyof GrinderTelemetry;
    accent: string;
    transform?: (v: number) => number;
}): ReactElement {
    const allTelemetry = useStore(grinderTelemetryStore, {});
    const telemetry = allTelemetry[deviceId] ?? getGrinderTelemetry(deviceId);
    const value = telemetry[telemetryKey];

    return <StatusMeter label={label} value={transform(value)} accent={accent} />;
}
