import { type ReactElement } from 'react';

import { ChevronLeft, ChevronRight, X } from 'lucide-react';

import { Button } from '#/components/ui/button';
import { Slider } from '#/components/ui/slider';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';

import { setVirtualKeyboardOctave } from '../../../useCases/togglePanel/panelToggles/setVirtualKeyboardOctave';
import { setVirtualKeyboardVelocity } from '../../../useCases/togglePanel/panelToggles/setVirtualKeyboardVelocity';

type VirtualKeyboardToolbarProps = {
    onClose?: () => void;
    liveNoteStatus: string | null;
    octave: number;
    velocity: number;
};

// The status stays mounted while empty, or a screen reader would miss the failure that fills it.
const KeyboardTitle = ({ liveNoteStatus }: { liveNoteStatus: string | null }): ReactElement => (
    <div className="virtual-keyboard-title flex min-w-0 items-center">
        {liveNoteStatus === null ? (
            <span className="text-[13px] leading-4 text-text-primary">Keyboard</span>
        ) : null}
        <span
            role="status"
            aria-live="polite"
            aria-atomic="true"
            className="line-clamp-2 text-[11px] leading-[14px] text-state-danger"
        >
            {liveNoteStatus}
        </span>
    </div>
);

// The negative margin puts the cross, not the key's padding, on the column's edge.
const CloseControl = ({ onClose }: { onClose: () => void }): ReactElement => (
    <Tooltip>
        <TooltipTrigger asChild>
            <Button
                variant="ghost"
                size="bar"
                onClick={onClose}
                aria-label="Close virtual keyboard"
                aria-keyshortcuts="Escape"
                className="virtual-keyboard-close -mr-[9px] gap-[5px]"
            >
                Esc
                <X className="size-3" />
            </Button>
        </TooltipTrigger>
        <TooltipContent>Close keyboard</TooltipContent>
    </Tooltip>
);

const OctaveControls = ({ octave }: { octave: number }): ReactElement => (
    <div className="virtual-keyboard-octave grid grid-cols-[32px_1fr_32px] items-center text-center">
        <Tooltip>
            <TooltipTrigger asChild>
                <Button
                    size="bar"
                    onClick={() => setVirtualKeyboardOctave(octave - 1)}
                    aria-label="Octave down"
                    aria-keyshortcuts="Z"
                    disabled={octave <= 0}
                    className="gap-0.5 px-0"
                >
                    <ChevronLeft className="size-2.5" />Z
                </Button>
            </TooltipTrigger>
            <TooltipContent>Octave down (Z)</TooltipContent>
        </Tooltip>
        <span className="text-dense leading-4 text-text-tertiary">
            Octave<span className="ml-[5px] tabular-nums text-text-primary">{octave}</span>
        </span>
        <Tooltip>
            <TooltipTrigger asChild>
                <Button
                    size="bar"
                    onClick={() => setVirtualKeyboardOctave(octave + 1)}
                    aria-label="Octave up"
                    aria-keyshortcuts="X"
                    disabled={octave >= 8}
                    className="gap-0.5 px-0"
                >
                    X<ChevronRight className="size-2.5" />
                </Button>
            </TooltipTrigger>
            <TooltipContent>Octave up (X)</TooltipContent>
        </Tooltip>
    </div>
);

const VelocityControl = ({ velocity }: { velocity: number }): ReactElement => (
    <div className="virtual-keyboard-velocity text-dense leading-4">
        <span className="virtual-keyboard-velocity-label text-text-tertiary">Velocity</span>
        {/* Three digits wide, so the short slider beside it keeps its place while it is dragged. */}
        <span className="min-w-[3ch] text-right tabular-nums text-text-primary">{velocity}</span>
        <div className="virtual-keyboard-velocity-slider flex min-w-0 items-center">
            <Slider
                value={[velocity]}
                min={1}
                max={127}
                step={1}
                rangeClassName="bg-virtual-key-velocity-fill"
                aria-label="Note velocity"
                onValueChange={(values) => {
                    const nextValue = values[0];
                    if (nextValue !== undefined) {
                        setVirtualKeyboardVelocity(nextValue);
                    }
                }}
            />
        </div>
    </div>
);

export const VirtualKeyboardToolbar = ({
    onClose,
    liveNoteStatus,
    octave,
    velocity,
}: VirtualKeyboardToolbarProps): ReactElement => (
    <div className="virtual-keyboard-controls w-32 shrink-0">
        <KeyboardTitle liveNoteStatus={liveNoteStatus} />
        {onClose ? <CloseControl onClose={onClose} /> : null}
        <OctaveControls octave={octave} />
        <VelocityControl velocity={velocity} />
    </div>
);
