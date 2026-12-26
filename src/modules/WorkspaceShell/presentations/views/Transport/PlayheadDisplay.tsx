import { type ReactElement } from 'react';

import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';

import { type TimeDisplayMode } from '../../../models/WorkspaceState';
import { toggleTimeDisplayMode } from '../../../useCases/togglePanel/panelToggles/toggleTimeDisplayMode';
import { TransportSegmentedReadout } from '../../components/Transport/TransportSegmentedReadout';
import { usePlayheadReadout } from '../../hooks/usePlayheadReadout';

type PlayheadDisplayProps = {
    tempo: number;
    timeDisplayMode: TimeDisplayMode;
};

const MODE_TEXT = {
    musical: {
        separators: ['.', '.'],
        label: 'Playhead position — click to switch to wall-clock time',
        hint: 'Click to switch to wall-clock time',
    },
    time: {
        separators: [':', '.'],
        label: 'Playhead position — click to switch to bars and beats',
        hint: 'Click to switch to bars & beats',
    },
} satisfies Record<TimeDisplayMode, { separators: [string, string]; label: string; hint: string }>;

/** The first two columns of the transport well: the position, and the section at the playhead. */
export const PlayheadDisplay = ({ tempo, timeDisplayMode }: PlayheadDisplayProps): ReactElement => {
    const { segments, firstSegmentRef, secondSegmentRef, thirdSegmentRef, sectionName, sectionRef, isRecording } =
        usePlayheadReadout(tempo, timeDisplayMode === 'musical');
    const text = MODE_TEXT[timeDisplayMode];

    return (
        <>
            <Tooltip>
                <TooltipTrigger asChild>
                    <TransportSegmentedReadout
                        data-testid="transport-playhead"
                        segments={segments}
                        separators={text.separators}
                        firstSegmentRef={firstSegmentRef}
                        secondSegmentRef={secondSegmentRef}
                        thirdSegmentRef={thirdSegmentRef}
                        recording={isRecording}
                        onClick={toggleTimeDisplayMode}
                        ariaLabel={text.label}
                    />
                </TooltipTrigger>
                <TooltipContent>{text.hint}</TooltipContent>
            </Tooltip>
            <div className="transport-bar__section grid w-[74px] shrink-0 gap-px">
                <span
                    ref={sectionRef}
                    className="min-w-0 truncate text-xs leading-4 font-medium"
                    title={sectionName}
                    data-testid="transport-section"
                >
                    {sectionName}
                </span>
                <span className="text-[11px] leading-[14px] tracking-[0.01em] text-text-tertiary">Section</span>
            </div>
        </>
    );
};
