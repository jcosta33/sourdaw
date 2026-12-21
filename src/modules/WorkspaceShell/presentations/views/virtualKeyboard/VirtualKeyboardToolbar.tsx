import { type ReactElement } from 'react';

import { ChevronLeft, ChevronRight, Minus, Plus, X } from 'lucide-react';

import { DawControlStrip } from '#/components/daw/DawControlStrip';
import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { DawInlineHint } from '#/components/daw/DawInlineHint';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Slider } from '#/components/ui/slider';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';

import { setVirtualKeyboardOctave } from '../../../useCases/togglePanel/panelToggles/setVirtualKeyboardOctave';
import { setVirtualKeyboardVelocity } from '../../../useCases/togglePanel/panelToggles/setVirtualKeyboardVelocity';

type VirtualKeyboardToolbarProps = {
    onClose?: () => void;
    liveNoteStatus: string | null;
    octave: number;
    velocity: number;
};

const VirtualKeyboardHint = ({ liveNoteStatus }: { liveNoteStatus: string | null }): ReactElement => (
    <DawInlineHint
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className={cn(
            'font-mono',
            liveNoteStatus === null
                ? 'hidden bg-black/[0.2] text-white/30 md:inline-flex'
                : 'inline-flex bg-[var(--color-state-danger)]/10 text-[var(--color-state-danger)]'
        )}
    >
        {liveNoteStatus ?? 'Keys captured while open · A…; white · W E T Y U O P black · Z/X octave · Esc closes'}
    </DawInlineHint>
);

const VirtualKeyboardHeader = ({
    onClose,
    liveNoteStatus,
}: {
    onClose: (() => void) | undefined;
    liveNoteStatus: string | null;
}): ReactElement => (
    <DawHeaderBand
        compact
        title="Virtual keyboard"
        titleClassName="text-white/56"
        className="border-b border-white/[0.06] bg-black/[0.16]"
        actions={
            onClose ? (
                <Tooltip>
                    <TooltipTrigger asChild>
                        <Button
                            variant="ghost"
                            size="icon-xs"
                            onClick={onClose}
                            aria-label="Close virtual keyboard"
                            className="text-white/40 hover:text-white"
                        >
                            <X className="size-3" />
                        </Button>
                    </TooltipTrigger>
                    <TooltipContent>Close keyboard</TooltipContent>
                </Tooltip>
            ) : null
        }
    >
        <VirtualKeyboardHint liveNoteStatus={liveNoteStatus} />
    </DawHeaderBand>
);

const OctaveControls = ({ octave }: { octave: number }): ReactElement => (
    <>
        <span className="text-[9px] uppercase tracking-wider text-white/40 mr-0.5">Oct</span>
        <Tooltip>
            <TooltipTrigger asChild>
                <Button
                    variant="ghost"
                    size="icon-xs"
                    onClick={() => setVirtualKeyboardOctave(octave - 1)}
                    aria-label="Octave down"
                    disabled={octave <= 0}
                    className="text-white/60 hover:text-white"
                >
                    <ChevronLeft className="size-3" />
                </Button>
            </TooltipTrigger>
            <TooltipContent>Octave down (Z)</TooltipContent>
        </Tooltip>
        <span className="text-[11px] font-semibold tabular-nums w-5 text-center text-white/90">{octave}</span>
        <Tooltip>
            <TooltipTrigger asChild>
                <Button
                    variant="ghost"
                    size="icon-xs"
                    onClick={() => setVirtualKeyboardOctave(octave + 1)}
                    aria-label="Octave up"
                    disabled={octave >= 8}
                    className="text-white/60 hover:text-white"
                >
                    <ChevronRight className="size-3" />
                </Button>
            </TooltipTrigger>
            <TooltipContent>Octave up (X)</TooltipContent>
        </Tooltip>
    </>
);

const VelocityControl = ({ velocity }: { velocity: number }): ReactElement => (
    <>
        <Minus className="size-2.5 text-white/30 shrink-0" />
        <Slider
            value={[velocity]}
            min={1}
            max={127}
            step={1}
            className="w-16"
            trackClassName="h-1 border border-control-rail-edge bg-surface-inset shadow-[inset_0_1px_2px_rgba(0,0,0,0.45)]"
            rangeClassName="[background:linear-gradient(180deg,var(--color-control-fill-lavender-top)_0%,var(--color-control-fill-lavender-bottom)_100%)] shadow-[0_0_10px_rgba(170,135,200,0.18)]"
            thumbClassName="size-3 rounded-[3px] hover:ring-[rgba(170,135,200,0.28)] focus-visible:ring-[rgba(170,135,200,0.38)]"
            aria-label="Note velocity"
            onValueChange={(values) => {
                const nextValue = values[0];
                if (nextValue !== undefined) {
                    setVirtualKeyboardVelocity(nextValue);
                }
            }}
        />
        <Plus className="size-2.5 text-white/30 shrink-0" />
        <span className="text-[9px] tabular-nums text-white/40 w-5 text-right">{velocity}</span>
    </>
);

export const VirtualKeyboardToolbar = ({
    onClose,
    liveNoteStatus,
    octave,
    velocity,
}: VirtualKeyboardToolbarProps): ReactElement => (
    <>
        <VirtualKeyboardHeader onClose={onClose} liveNoteStatus={liveNoteStatus} />
        <DawControlStrip className="justify-end border-b border-white/[0.04] bg-black/[0.12] px-2.5 py-1.5">
            <Row gap={0.5} shrink={false} className="ml-auto">
                <OctaveControls octave={octave} />
                <div className="w-px h-3.5 bg-white/10 mx-1" />
                <VelocityControl velocity={velocity} />
            </Row>
        </DawControlStrip>
    </>
);
