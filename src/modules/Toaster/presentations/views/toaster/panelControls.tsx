import { type ReactElement, type ReactNode } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawPluginSectionCard } from '#/components/daw/DawPluginSectionCard';
import { padColorStyle } from '#/components/daw/padColorStyle';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Grid, Row, Stack } from '#/components/layout';
import { MAX_AUDIBLE_FREQ_HZ, MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';
import { cn } from '#/utils/Styles/cn';

import { type PadState } from '../../../models/ToasterKit';
import { type SixteenLevelsTarget } from '../../../useCases/sixteenLevels';
import { setToasterPadParam } from '../../../useCases/toasterParamBridge/setToasterPadParam';

import type { getToasterPadCapabilities } from '../../../useCases/getToasterPadCapabilities';

export type PadCapabilities = ReturnType<typeof getToasterPadCapabilities> | null;

export const SectionCard = ({
    title,
    detail,
    className,
    children,
}: {
    title: string;
    detail?: string;
    className?: string;
    children: ReactNode;
}): ReactElement => (
    <DawPluginSectionCard
        className={cn('toaster-window shrink-0', className)}
        title={title}
        detail={detail}
        titleClassName="text-[var(--color-accent-peach)]/70"
    >
        {children}
    </DawPluginSectionCard>
);

export const Knob = ({
    value,
    label,
    min,
    max,
    step,
    defaultValue,
    onChange,
    readout,
    gestureOwner,
    unavailable = false,
}: {
    value: number;
    label: string;
    min: number;
    max: number;
    step: number;
    defaultValue: number;
    onChange: (value: number) => void;
    readout: string;
    gestureOwner?: string;
    unavailable?: boolean;
}): ReactElement => (
    <Stack align="center" gap={1}>
        <RotaryKnob
            value={value}
            onChange={onChange}
            min={min}
            max={max}
            step={step}
            defaultValue={defaultValue}
            size="sm"
            gestureOwner={gestureOwner}
            aria-label={label}
            disabled={unavailable}
            title={unavailable ? `${label} is unavailable for this pad sound` : undefined}
        />
        <div className="text-center">
            <div className="text-[8px] uppercase tracking-[0.2em] text-muted-foreground/60">{label}</div>
            <div className="font-mono text-[9px] text-foreground/85">
                {unavailable ? `Unavailable · ${readout}` : readout}
            </div>
        </div>
    </Stack>
);

// The closed FM hat caps the DSP decay at 60 ms (hihat.rs).
export const CLOSED_FM_HIT_MAX = (0.06 - 0.01) / 0.79;

export function getEffectiveTarget(target: SixteenLevelsTarget, capabilities: PadCapabilities): SixteenLevelsTarget {
    if ((target === 'tune' && !capabilities?.tune) || (target === 'decay' && !capabilities?.hit)) {
        return 'velocity';
    }
    return target;
}

export function SixteenLevelsTargetSelect({
    value,
    capabilities,
    onChange,
}: {
    value: SixteenLevelsTarget;
    capabilities: PadCapabilities;
    onChange: (target: SixteenLevelsTarget) => void;
}): ReactElement {
    return (
        <DawCompactSelect
            size="micro"
            value={value}
            onChange={(event) => onChange(event.target.value as SixteenLevelsTarget)}
            aria-label="16 Levels target"
        >
            <option value="tune" disabled={!capabilities?.tune}>
                Tune{!capabilities?.tune ? ' (unavailable for this pad)' : ''}
            </option>
            <option value="velocity">Velocity</option>
            <option value="decay" disabled={!capabilities?.hit}>
                Decay{!capabilities?.hit ? ' (unavailable for this pad)' : ''}
            </option>
            <option value="filter">Filter</option>
        </DawCompactSelect>
    );
}

export function SelectedPadIdentity({
    selectedPad,
    selectedPadIndex,
}: {
    selectedPad: PadState;
    selectedPadIndex: number;
}): ReactElement {
    return (
        <Row gap={3} className="toaster-window px-3 py-3">
            <Row
                justify="center"
                shrink={false}
                className="pad-tint size-12 rounded-[16px] border"
                style={{
                    ...padColorStyle(selectedPad.color),
                    background:
                        'linear-gradient(180deg, color-mix(in srgb, var(--pad-line) 20%, transparent), rgba(0,0,0,0.18))',
                    borderColor: 'color-mix(in srgb, var(--pad-line) 40%, transparent)',
                    boxShadow: '0 0 18px color-mix(in srgb, var(--pad-line) 13%, transparent)',
                }}
            >
                <span className="text-[11px] font-semibold text-white/82">{selectedPadIndex + 1}</span>
            </Row>
            <div className="min-w-0">
                <div className="wrap-anywhere text-[12px] font-semibold text-foreground">{selectedPad.name}</div>
                <div className="wrap-anywhere text-[9px] uppercase tracking-wide text-muted-foreground/60">
                    {selectedPad.engineType.replaceAll('-', ' ')}
                </div>
            </div>
        </Row>
    );
}

export function PadBrightnessKnob({
    deviceId,
    selectedPadIndex,
    selectedPad,
}: {
    deviceId: string;
    selectedPadIndex: number;
    selectedPad: PadState;
}): ReactElement {
    return (
        <Knob
            value={selectedPad.filterCutoff}
            onChange={(value) => setToasterPadParam(deviceId, selectedPadIndex, 'filterCutoff', value)}
            label="Bright"
            min={MIN_AUDIBLE_FREQ_HZ}
            max={MAX_AUDIBLE_FREQ_HZ}
            step={10}
            defaultValue={MAX_AUDIBLE_FREQ_HZ}
            readout={
                selectedPad.filterCutoff >= 1000
                    ? `${(selectedPad.filterCutoff / 1000).toFixed(1)}k`
                    : `${selectedPad.filterCutoff.toFixed(0)}`
            }
        />
    );
}

export function SelectedPadControls({
    deviceId,
    selectedPadIndex,
    selectedPad,
    capabilities,
}: {
    deviceId: string;
    selectedPadIndex: number;
    selectedPad: PadState;
    capabilities: PadCapabilities;
}): ReactElement {
    const hitMax = capabilities?.closedFmHit ? CLOSED_FM_HIT_MAX : 1;
    let hitValue = selectedPad.decay;
    if (capabilities?.closedFmHit) {
        hitValue = Math.max(0, Math.min(1, selectedPad.decay / hitMax));
    }
    return (
        <SectionCard title="Selected pad">
            <SelectedPadIdentity selectedPad={selectedPad} selectedPadIndex={selectedPadIndex} />

            <Grid cols={3} gapX={2} gapY={3}>
                <Knob
                    value={hitValue}
                    onChange={(value) => setToasterPadParam(deviceId, selectedPadIndex, 'decay', value * hitMax)}
                    label="Hit"
                    gestureOwner={`${deviceId}:${selectedPadIndex}:${hitMax}`}
                    unavailable={!capabilities?.hit}
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={capabilities?.closedFmHit ? 1 : 0.5}
                    readout={`${Math.round(hitValue * 100)}%`}
                />
                <Knob
                    value={selectedPad.tone}
                    onChange={(value) => setToasterPadParam(deviceId, selectedPadIndex, 'tone', value)}
                    label="Tone"
                    unavailable={!capabilities?.tone}
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={0.5}
                    readout={`${Math.round(selectedPad.tone * 100)}%`}
                />
                <Knob
                    value={selectedPad.drive}
                    onChange={(value) => setToasterPadParam(deviceId, selectedPadIndex, 'drive', value)}
                    label="Crunch"
                    unavailable={!capabilities?.crunch}
                    min={0}
                    max={10}
                    step={0.1}
                    defaultValue={0}
                    readout={selectedPad.drive.toFixed(1)}
                />
                <Knob
                    value={selectedPad.volume}
                    onChange={(value) => setToasterPadParam(deviceId, selectedPadIndex, 'volume', value)}
                    label="Level"
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={0.8}
                    readout={`${Math.round(selectedPad.volume * 100)}%`}
                />
                <Knob
                    value={selectedPad.pan}
                    onChange={(value) => setToasterPadParam(deviceId, selectedPadIndex, 'pan', value)}
                    label="Pan"
                    min={-1}
                    max={1}
                    step={0.01}
                    defaultValue={0}
                    readout={selectedPad.pan.toFixed(2)}
                />
                <PadBrightnessKnob deviceId={deviceId} selectedPadIndex={selectedPadIndex} selectedPad={selectedPad} />
            </Grid>
        </SectionCard>
    );
}
