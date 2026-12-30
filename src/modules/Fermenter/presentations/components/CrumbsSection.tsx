/**
 * The Sampler engine's group in the Oscillator tab's row: start, end and the play mode.
 */
import { type ReactElement } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DeviceKnob } from '#/components/daw/DeviceKnob';
import { Button } from '#/components/ui/button';

import { fermenterParamDefault } from './fermenterParamDefault';
import { formatPercent, speakPercent } from './knobValueText';
import { namedKnob } from './namedKnob';
import { PartGroup } from './PartGroup';

const MODE_NAMES = ['One-shot', 'Loop', 'Ping-pong'] as const;

const StartKnob = namedKnob('Sampler start');
const EndKnob = namedKnob('Sampler end');

type CrumbsSectionProps = {
    className?: string;
    mode: number;
    start: number;
    end: number;
    onParam: (key: string, value: number) => void;
};

export const CrumbsSection = ({ className = '', mode, start, end, onParam }: CrumbsSectionProps): ReactElement => (
    <PartGroup name="Sample" className={className}>
        <div className="flex items-center gap-[18px]">
            <div className="grid min-w-0 flex-1 grid-cols-2 justify-items-center">
                <DeviceKnob
                    size="panel-sm"
                    tone="fermenter"
                    rotaryKnob={StartKnob}
                    paramId="samplerStart"
                    name="Start"
                    valueText={formatPercent(start)}
                    spokenText={speakPercent(start)}
                    value={start}
                    onChange={(value) => onParam('samplerStart', value)}
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={fermenterParamDefault('samplerStart')}
                />
                <DeviceKnob
                    size="panel-sm"
                    tone="fermenter"
                    rotaryKnob={EndKnob}
                    paramId="samplerEnd"
                    name="End"
                    valueText={formatPercent(end)}
                    spokenText={speakPercent(end)}
                    value={end}
                    onChange={(value) => onParam('samplerEnd', value)}
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={fermenterParamDefault('samplerEnd')}
                />
            </div>
            <div className="w-[86px] shrink-0">
                <DawKeySlot size="panel" columns={{ most: 1, minWidth: 64 }} role="group" aria-label="Play mode">
                    {MODE_NAMES.map((name, index) => (
                        <Button
                            key={name}
                            type="button"
                            variant="segment"
                            size="panel-segment"
                            // As high as the noise colour keys beside it.
                            className="h-[22px]"
                            aria-pressed={mode === index}
                            onClick={() => onParam('samplerMode', index)}
                        >
                            {name}
                        </Button>
                    ))}
                </DawKeySlot>
            </div>
        </div>
    </PartGroup>
);
