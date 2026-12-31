import { type ReactElement } from 'react';

import { ChevronDown } from 'lucide-react';

import { Button } from '#/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

const OUTPUT_NAMES = { main: 'Main 1/2', cue: 'Cue 3/4' };
const UNAVAILABLE_INK_CLASS_NAME = 'text-label-unavailable forced-colors:text-[GrayText]';

export const CUE_UNAVAILABLE_REASONS = {
    native: 'Cue is unavailable while native playback owns the output.',
    stereo: 'Cue needs an output with at least four channels.',
    unavailable: 'Cue output is unavailable.',
    available: undefined,
};

type AuditionOutputControlProps = {
    output: 'main' | 'cue';
    availability: 'available' | 'stereo' | 'native' | 'unavailable';
    onChange: (destination: 'main' | 'cue') => void;
};

export function AuditionOutputControl({ output, availability, onChange }: AuditionOutputControlProps): ReactElement {
    const reason = CUE_UNAVAILABLE_REASONS[availability];
    // Why the output that is chosen cannot be used; undefined while it can.
    let chosenReason: string | undefined;
    let cueNameInk = reason && UNAVAILABLE_INK_CLASS_NAME;
    if (output === 'cue') {
        chosenReason = reason;
        // In the list too, the chosen output is a value.
        cueNameInk = reason && 'text-text-secondary';
    }
    const handleValueChange = (value: string): void => {
        if (value === 'main') {
            onChange('main');
            return;
        }
        // The unavailable item stays focusable, so choosing it has to be refused here.
        if (reason === undefined) {
            onChange('cue');
        }
    };

    return (
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    aria-label={`Audition output, ${OUTPUT_NAMES[output]}`}
                    title={chosenReason}
                    className={`daw-recess h-[26px] w-[92px] justify-between gap-1 rounded-sm px-2 text-[11px] text-foreground hover:bg-accent ${FORCED_EDGE_CLASS_NAME}`}
                >
                    {/* The chosen output is a value: it says where the sound would go, so it stays readable. */}
                    <span className={cn('truncate leading-[14px]', chosenReason && 'text-text-secondary')}>
                        {OUTPUT_NAMES[output]}
                    </span>
                    <ChevronDown className="size-3 text-text-secondary" aria-hidden="true" />
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
                <DropdownMenuRadioGroup value={output} onValueChange={handleValueChange}>
                    <DropdownMenuRadioItem value="main">{OUTPUT_NAMES.main}</DropdownMenuRadioItem>
                    <DropdownMenuRadioItem
                        value="cue"
                        aria-disabled={reason === undefined ? undefined : true}
                        // Its dimmed name is too faint on the highlight; the focus line still marks it.
                        className={reason && 'aria-disabled:focus:bg-transparent'}
                        onSelect={(event) => {
                            if (reason !== undefined) {
                                event.preventDefault();
                            }
                        }}
                    >
                        <span className="block max-w-[13rem] whitespace-normal">
                            <span className={cn('block', cueNameInk)}>
                                {OUTPUT_NAMES.cue}
                            </span>
                            {reason === undefined ? null : (
                                <span className="block text-[11px] leading-[14px] text-text-secondary">{reason}</span>
                            )}
                        </span>
                    </DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
            </DropdownMenuContent>
        </DropdownMenu>
    );
}
