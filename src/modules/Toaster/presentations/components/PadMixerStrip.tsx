import { useId, type ReactElement } from 'react';

import { LatchButton } from '#/components/daw/LatchButton';
import { padColorStyle } from '#/components/daw/padColorStyle';
import { Row, Stack } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

import { type PadState } from '../../models/ToasterKit';

import { formatPan } from './formatPan';
import { PadMixerFader } from './PadMixerFader';
import { PadMixerStripName } from './PadMixerStripName';
import { type StartFaderDrag } from './useFaderDrag';

// Drawn 19 by 18. The pseudo element makes 24 by 24 to hit: each key reaches 4px outward and 1px into the
// 2px between them, so the two areas meet and never overlap.
// Under forced colours a key has a border, which the areas make up for in `main.css`.
const KEY_CLASS_NAME = 'toaster-strip-key h-[18px] w-[19px] rounded-micro font-[450] after:-inset-y-[3px]';

type PadMixerStripProps = {
    pad: PadState;
    selected: boolean;
    onSelect?: () => void;
    onParam: (key: string, value: number) => void;
    startDrag: StartFaderDrag;
};

function StripKeys({ pad, onParam }: Pick<PadMixerStripProps, 'pad' | 'onParam'>): ReactElement {
    return (
        <Row align="stretch" shrink={false} className="gap-0.5">
            <LatchButton
                active={pad.muted}
                variant="mute"
                size="icon-sm"
                data-strip-key="mute"
                aria-label={`Mute ${pad.name}`}
                aria-pressed={pad.muted}
                title={`Mute ${pad.name}`}
                className={cn(KEY_CLASS_NAME, 'after:-left-1 after:-right-px')}
                onClick={() => onParam('muted', pad.muted ? 0 : 1)}
            >
                M
            </LatchButton>
            <LatchButton
                active={pad.soloed}
                variant="solo"
                size="icon-sm"
                data-strip-key="solo"
                aria-label={`Solo ${pad.name}`}
                aria-pressed={pad.soloed}
                title={`Solo ${pad.name}`}
                className={cn(KEY_CLASS_NAME, 'after:-left-px after:-right-1')}
                onClick={() => onParam('soloed', pad.soloed ? 0 : 1)}
            >
                S
            </LatchButton>
        </Row>
    );
}

export const PadMixerStrip = ({ pad, selected, onSelect, onParam, startDrag }: PadMixerStripProps): ReactElement => {
    const panId = useId();

    return (
        <Stack
            align="center"
            className="pad-tint toaster-strip relative min-w-0 gap-[7px]"
            data-mixer-strip=""
            style={padColorStyle(pad.color)}
        >
            <PadMixerFader
                padName={pad.name}
                volume={pad.volume}
                muted={pad.muted}
                onVolume={(volume) => onParam('volume', volume)}
                startDrag={startDrag}
            />

            <Stack align="center" shrink={false} className="gap-0.5 font-mono text-[11px] tabular-nums">
                <span aria-hidden="true" data-strip-volume="" className="leading-[14px] text-text-secondary">
                    {Math.round(pad.volume * 100)}
                </span>
                <span id={panId} data-strip-pan="" className="leading-[13px] text-text-tertiary">
                    <span className="sr-only">Pan</span> {formatPan(pad.pan)}
                </span>
            </Stack>

            <StripKeys pad={pad} onParam={onParam} />

            <PadMixerStripName name={pad.name} selected={selected} describedBy={panId} onSelect={onSelect} />
        </Stack>
    );
};
