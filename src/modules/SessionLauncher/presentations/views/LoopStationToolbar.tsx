import { type ReactElement, useState } from 'react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Input } from '#/components/ui/input';

import { MAX_FIXED_LOOP_BARS, setFixedLoopLength } from '../../useCases/loopStation/setFixedLoopLength';
import { stopAllSlots } from '../../useCases/loopStation/stopAllSlots';
import { toggleArm } from '../../useCases/loopStation/toggleArm';
import { toggleSync } from '../../useCases/loopStation/toggleSync';

import { LoopStationBarReadout } from './LoopStationBarReadout';

type LoopStationToolbarProps = {
    syncToTransport: boolean;
    armed: boolean;
    fixedLoopLengthBars: number;
    isTicking: boolean;
    numerator: number;
    discretePlayheadPosition: number;
};

// A length of 0 is no fixed length, which the field words as its placeholder.
function toDraft(bars: number): string {
    return bars === 0 ? '' : String(bars);
}

function FixedLoopLengthField({ bars }: { bars: number }): ReactElement {
    const [field, setField] = useState(() => ({ bars, draft: toDraft(bars) }));
    // The draft follows the stored length whenever that changes underneath it.
    if (field.bars !== bars) {
        setField({ bars, draft: toDraft(bars) });
    }
    const commit = (input: HTMLInputElement): void => {
        const draft = toDraft(setFixedLoopLength(input.valueAsNumber));
        // Text that is no number reads as blank, so the blank draft alone would never overwrite it.
        input.value = draft;
        setField((current) => ({ ...current, draft }));
    };

    return (
        <Row as="label" gap={2} className="ml-3 text-dense text-text-tertiary">
            <span>Length</span>
            <Input
                type="number"
                min={0}
                max={MAX_FIXED_LOOP_BARS}
                step={1}
                value={field.draft}
                placeholder={bars === 0 ? 'Auto' : undefined}
                onChange={(event) => setField({ bars, draft: event.target.value })}
                onBlur={(event) => commit(event.currentTarget)}
                onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing) {
                        return;
                    }
                    if (event.key === 'Enter') {
                        commit(event.currentTarget);
                    }
                }}
                className="h-[26px] w-[58px] px-[9px] pt-0 pb-px text-dense placeholder:text-text-primary [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none"
                aria-label="Fixed loop length in bars (0 = Auto)"
            />
            <span>bars</span>
        </Row>
    );
}

export const LoopStationToolbar = ({
    syncToTransport,
    armed,
    fixedLoopLengthBars,
    isTicking,
    numerator,
    discretePlayheadPosition,
}: LoopStationToolbarProps): ReactElement => (
    <Row role="toolbar" aria-label="Loop Station" className="h-[38px] shrink-0 px-1.5">
        <LoopStationBarReadout
            syncToTransport={syncToTransport}
            isTicking={isTicking}
            numerator={numerator}
            discretePlayheadPosition={discretePlayheadPosition}
        />
        <Button
            size="bar"
            className="ml-1"
            aria-pressed={syncToTransport}
            aria-label="Sync to transport"
            onClick={toggleSync}
        >
            Sync
        </Button>
        <Button size="bar" className="ml-1" aria-pressed={armed} onClick={toggleArm}>
            Arm keys
        </Button>
        <FixedLoopLengthField bars={fixedLoopLengthBars} />
        <Button size="bar" className="ml-auto w-[112px] gap-[7px]" aria-label="Stop all loops" onClick={stopAllSlots}>
            <span aria-hidden="true" className="size-[9px] rounded-[1.5px] bg-current forced-colors:bg-[ButtonText]" />
            Stop all
        </Button>
    </Row>
);
