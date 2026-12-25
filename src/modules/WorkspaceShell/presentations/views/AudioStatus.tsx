import { type ReactElement } from 'react';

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
export const AudioStatus = ({ refs, onOpenLicenses }: AudioStatusProps): ReactElement => (
    <Popover>
        <PopoverTrigger asChild>
            <StatusBarKey ref={refs.engineState} className="gap-[7px]" title="Engine: suspended">
                <span ref={refs.engineLamp} aria-hidden="true" className={getEngineLampClassName('muted')} />
                <span ref={refs.engineWord} className="truncate">
                    Audio starting
                </span>
            </StatusBarKey>
        </PopoverTrigger>
        <PopoverContent side="top" align="start" aria-label="Audio status" className="w-64">
            <AudioStatusMetrics refs={refs} />
            <AudioStatusFoot onOpenLicenses={onOpenLicenses} />
        </PopoverContent>
    </Popover>
);
