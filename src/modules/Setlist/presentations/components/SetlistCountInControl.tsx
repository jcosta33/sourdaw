import { type ReactElement, useId } from 'react';

import { Info, Timer } from 'lucide-react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';

export const SETLIST_COUNT_IN_UNAVAILABLE_REASON =
    'Setlist count-in is not yet applied to playback or cues. Recording count-in is configured separately.';

type SetlistCountInControlProps = {
    countInBars: number;
};

export const SetlistCountInControl = ({ countInBars }: SetlistCountInControlProps): ReactElement => {
    const reasonId = useId();

    return (
        <Row gap={1} className="text-[10px] text-muted-foreground">
            <Tooltip>
                <TooltipTrigger asChild>
                    <span className="inline-flex cursor-not-allowed items-center gap-1">
                        <Timer className="size-3" aria-hidden="true" />
                        <span>Count-in</span>
                        <DawCompactInput
                            size="micro"
                            align="center"
                            className="w-10"
                            type="number"
                            min={0}
                            max={8}
                            value={String(countInBars)}
                            readOnly
                            disabled
                            aria-label="Count-in bars"
                            aria-describedby={reasonId}
                        />
                        <span>bars</span>
                    </span>
                </TooltipTrigger>
                <TooltipContent>{SETLIST_COUNT_IN_UNAVAILABLE_REASON}</TooltipContent>
            </Tooltip>
            <Tooltip>
                <TooltipTrigger asChild>
                    <Button
                        variant="ghost"
                        size="icon-xs"
                        type="button"
                        aria-label="Why Setlist count-in is unavailable"
                        aria-describedby={reasonId}
                    >
                        <Info className="size-3" aria-hidden="true" />
                    </Button>
                </TooltipTrigger>
                <TooltipContent>{SETLIST_COUNT_IN_UNAVAILABLE_REASON}</TooltipContent>
            </Tooltip>
            <span id={reasonId} className="sr-only">
                {SETLIST_COUNT_IN_UNAVAILABLE_REASON}
            </span>
        </Row>
    );
};
