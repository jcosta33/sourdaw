import { type ReactElement, useState } from 'react';

import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';

import { getEngineLampClassName } from '../helpers/getEngineLampClassName';
import { type StatusBarMetricRefs } from '../hooks/useStatusBarMetrics';

import { AudioStatusFoot } from './AudioStatusFoot';
import { AudioStatusMetrics } from './AudioStatusMetrics';
import { StatusBarKey } from './StatusBarKey';

type AudioStatusProps = {
    refs: StatusBarMetricRefs;
    onOpenLicenses: () => void;
};

/** The engine's lamp and word, as the key that opens the Audio status card. */
export const AudioStatus = ({ refs, onOpenLicenses }: AudioStatusProps): ReactElement => {
    const [open, setOpen] = useState(false);

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
                <StatusBarKey ref={refs.engineState} className="gap-[7px]" title="Engine: suspended">
                    <span ref={refs.engineLamp} aria-hidden="true" className={getEngineLampClassName('muted')} />
                    {/* Two unseen rows hold the widths of "starting" and "running", whichever is wider in the font in
                        use, so that ready, starting and running move nothing beside them. They add no text to the page
                        or to the key's name. A shorter word starts the width rather than sitting centred in it, as a
                        button's text would. */}
                    <span className="grid text-start before:invisible before:h-0 before:overflow-hidden before:content-['Audio_starting'_/_''] after:invisible after:h-0 after:overflow-hidden after:content-['Audio_running'_/_'']">
                        <span ref={refs.engineWord}>Audio starting</span>
                    </span>
                </StatusBarKey>
            </PopoverTrigger>
            <PopoverContent side="top" align="start" aria-label="Audio status" className="w-64">
                <AudioStatusMetrics refs={refs} />
                {/* The undo history opens outside the card, which would otherwise keep the keyboard inside. */}
                <AudioStatusFoot onOpenLicenses={onOpenLicenses} onToggleUndoHistory={() => setOpen(false)} />
            </PopoverContent>
        </Popover>
    );
};
