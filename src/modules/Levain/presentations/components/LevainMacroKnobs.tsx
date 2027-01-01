import { type ReactElement } from 'react';

import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { DeviceKnob } from '#/components/daw/DeviceKnob';
import { type GestureAuthority } from '#/components/daw/RotaryKnob';
import { cn } from '#/utils/Styles/cn';

import { LEVAIN_PART_CLASS_NAMES } from '../helpers/levainPartColours';
import { percentText, timeScaleText, toneText, vibratoText } from '../helpers/levainReadouts';

import { LevainStripGroup } from './LevainStripGroup';

type LevainMacros = {
    macros: readonly number[];
    labels: readonly string[];
    onMacroChange: (index: number, value: number, transient?: boolean) => void;
    gestureAuthority?: (index: number) => GestureAuthority;
    onGestureCancel?: (index: number) => void;
};

/** Where each macro stands in the patch, which is the order the engine knows them by. */
const MACRO = {
    dynamics: 0,
    expression: 1,
    vibrato: 2,
    tightness: 3,
    space: 4,
    tone: 5,
    attack: 6,
    release: 7,
} as const;

const MACRO_DEFAULTS = [0.5, 1.0, 0.0, 0.5, 0.5, 0.5, 0.5, 0.5] as const;

/** What one macro knob shares with the others: its name, its value and the travel every macro has. */
function macroKnobProps(
    { macros, labels, onMacroChange, gestureAuthority, onGestureCancel }: LevainMacros,
    index: number
) {
    const defaultValue = MACRO_DEFAULTS[index] ?? 0.5;
    return {
        name: labels[index] ?? '',
        value: macros[index] ?? defaultValue,
        onChange: (value: number, transient?: boolean) => onMacroChange(index, value, transient),
        min: 0,
        max: 1,
        step: 0.01,
        defaultValue,
        ...(gestureAuthority ? { gestureAuthority: gestureAuthority(index) } : {}),
        ...(onGestureCancel ? { onGestureCancel: () => onGestureCancel(index) } : {}),
    };
}

export function LevainPlayGroup({
    vibratoDepthMax,
    ...source
}: LevainMacros & { vibratoDepthMax: number }): ReactElement {
    const dynamics = macroKnobProps(source, MACRO.dynamics);
    const expression = macroKnobProps(source, MACRO.expression);
    const vibrato = macroKnobProps(source, MACRO.vibrato);
    return (
        <LevainStripGroup name="Play">
            <div className="flex w-[100px] justify-center">
                <DeviceKnob {...dynamics} size="panel-lg" valueText={percentText(dynamics.value)} />
            </div>
            <div className="flex w-[100px] justify-center">
                <DeviceKnob {...expression} size="panel-lg" valueText={percentText(expression.value)} />
            </div>
            <div className={cn('flex w-[100px] justify-center', LEVAIN_PART_CLASS_NAMES.held)}>
                <DeviceKnob {...vibrato} size="panel-lg" valueText={vibratoText(vibrato.value, vibratoDepthMax)} />
            </div>
        </LevainStripGroup>
    );
}

export function LevainShapeGroup(source: LevainMacros): ReactElement {
    const tone = macroKnobProps(source, MACRO.tone);
    const attack = macroKnobProps(source, MACRO.attack);
    const release = macroKnobProps(source, MACRO.release);
    const tightness = macroKnobProps(source, MACRO.tightness);
    return (
        <LevainStripGroup name="Shape">
            <div className="flex w-[78px] justify-center">
                <DeviceKnob {...tone} size="panel" bipolar valueText={toneText(tone.value)} />
            </div>
            <div className="flex w-[78px] justify-center">
                <DeviceKnob
                    {...attack}
                    size="panel"
                    bipolar
                    valueText={timeScaleText(attack.value)}
                    spokenText={timeScaleText(attack.value, 2)}
                />
            </div>
            <div className="flex w-[78px] justify-center">
                <DeviceKnob
                    {...release}
                    size="panel"
                    bipolar
                    valueText={timeScaleText(release.value)}
                    spokenText={timeScaleText(release.value, 2)}
                />
            </div>
            <div className="flex w-[78px] justify-center">
                <DeviceKnob {...tightness} size="panel" valueText={percentText(tightness.value)} />
            </div>
        </LevainStripGroup>
    );
}

/** Space balances the Close and Room mics, so without a Room mic it can't be set. */
export function LevainSpaceKnob({ available, ...source }: LevainMacros & { available: boolean }): ReactElement {
    const space = macroKnobProps(source, MACRO.space);
    const reason = available ? null : 'Space requires a loaded Room microphone position.';
    let valueText: string;
    if (available) {
        valueText = percentText(space.value);
    } else {
        valueText = 'No Room mic';
    }
    return (
        <div className="flex w-[78px] justify-center">
            <DeviceControlReason reason={reason}>
                {(reasonId) => (
                    <DeviceKnob
                        {...space}
                        size="panel"
                        valueText={valueText}
                        disabled={!available}
                        dimmed={!available}
                        aria-describedby={reasonId}
                    />
                )}
            </DeviceControlReason>
        </div>
    );
}
