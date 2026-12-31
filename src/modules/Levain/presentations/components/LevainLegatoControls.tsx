import { type ReactElement } from 'react';

import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { DeviceKnob } from '#/components/daw/DeviceKnob';
import { RotaryKnob, type RotaryKnobComponent } from '#/components/daw/RotaryKnob';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { LEVAIN_PART_ARC_COLOR, LEVAIN_PART_CLASS_NAMES } from '../helpers/levainPartColours';

import type { LegatoConfig } from '../../models/LevainPatch';

type LevainLegatoControlsProps = {
    config: LegatoConfig;
    /** Whether the loaded bank plays recorded slurs, which portamento velocity chooses between. */
    recordedSlurs: boolean;
    onChange: (partial: Partial<LegatoConfig>) => void;
};

// Each knob says more than the words printed under it.
const SlowDial: RotaryKnobComponent = (props) => (
    <RotaryKnob {...props} aria-label="Slow above, legato slow threshold" />
);
const FastDial: RotaryKnobComponent = (props) => (
    <RotaryKnob {...props} aria-label="Fast below, legato fast threshold" />
);
const PortamentoDial: RotaryKnobComponent = (props) => (
    <RotaryKnob {...props} aria-label="Portamento velocity threshold" />
);

/** The legato key, and what the engine does between held notes. */
function LegatoSwitch({ config, recordedSlurs, onChange }: LevainLegatoControlsProps): ReactElement {
    let reading = recordedSlurs ? 'Recorded' : '30 to 80 ms';
    if (!config.enabled) {
        reading = 'Off';
    }

    return (
        <div className="flex w-[88px] flex-col items-start text-[11px] leading-[14px] whitespace-nowrap">
            <Button
                type="button"
                size="panel"
                className="w-20"
                aria-label="Legato transitions"
                aria-pressed={config.enabled}
                onClick={() => onChange({ enabled: !config.enabled })}
            >
                Legato
            </Button>
            <span className="mt-[21px] text-text-tertiary">{recordedSlurs ? 'Slurs' : 'Glide'}</span>
            <span className="text-text-primary">{reading}</span>
        </div>
    );
}

function PortamentoKnob({ config, recordedSlurs, onChange }: LevainLegatoControlsProps): ReactElement {
    const reason = recordedSlurs ? null : 'Portamento needs a bank with recorded slurs.';
    return (
        <DeviceControlReason reason={reason}>
            {(reasonId) => (
                <DeviceKnob
                    size="panel"
                    name="Portamento"
                    rotaryKnob={PortamentoDial}
                    valueText={String(config.portamentoVelocityThreshold)}
                    value={config.portamentoVelocityThreshold}
                    onChange={(value) => onChange({ portamentoVelocityThreshold: Math.round(value) })}
                    min={0}
                    max={127}
                    step={1}
                    defaultValue={64}
                    arcColor={LEVAIN_PART_ARC_COLOR}
                    dimmed={!recordedSlurs}
                    aria-describedby={reasonId}
                />
            )}
        </DeviceControlReason>
    );
}

export function LevainLegatoControls(props: LevainLegatoControlsProps): ReactElement {
    const { config, onChange } = props;
    return (
        <section
            aria-label="Legato"
            className={cn('flex flex-wrap items-end justify-between gap-y-3', LEVAIN_PART_CLASS_NAMES.held)}
        >
            <LegatoSwitch {...props} />
            <div className="flex items-end">
                <div className="flex w-[78px] justify-center">
                    <DeviceKnob
                        size="panel"
                        name="Slow above"
                        rotaryKnob={SlowDial}
                        valueText={`${config.slowThresholdMs} ms`}
                        value={config.slowThresholdMs}
                        onChange={(value) => onChange({ slowThresholdMs: value })}
                        min={150}
                        max={500}
                        step={10}
                        defaultValue={300}
                        arcColor={LEVAIN_PART_ARC_COLOR}
                    />
                </div>
                <div className="flex w-[78px] justify-center">
                    <DeviceKnob
                        size="panel"
                        name="Fast below"
                        rotaryKnob={FastDial}
                        valueText={`${config.fastThresholdMs} ms`}
                        value={config.fastThresholdMs}
                        onChange={(value) => onChange({ fastThresholdMs: value })}
                        min={30}
                        max={200}
                        step={5}
                        defaultValue={100}
                        arcColor={LEVAIN_PART_ARC_COLOR}
                    />
                </div>
                <div className="flex w-[78px] justify-center">
                    <PortamentoKnob {...props} />
                </div>
            </div>
        </section>
    );
}
