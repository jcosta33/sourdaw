import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

// A waveform that turns into notes: the field takes audio or MIDI.
const WAVEFORM_PATH =
    'M4 22.15V25.85M8 19.68V28.32M12 18.34V29.66M16 12.28V35.72M20 17.46V30.54M24 13.25V34.75M28 11.68V36.32M32 10.27V37.73M36 16.52V31.48M40 8.69V39.31M44 7.45V40.55M48 16.06V31.94M52 8.9V39.1M56 12.95V35.05M60 11.42V36.58M64 12.25V35.75M68 9.09V38.91M72 6.77V41.23M76 9.97V38.03M80 12.12V35.88M84 12.65V35.35M88 11.57V36.43M92 18.35V29.65M96 14.63V33.37M100 18.82V29.18M104 19.04V28.96';
const NOTES_PATH = 'M116 30h12M130 22h8M140 14h16M158 22h8M168 30h8M178 36h18M198 24h10M210 16h10';

type LaunchDropFieldProps = {
    /** Files are being held over the window. */
    holding: boolean;
    className?: string;
};

/** Where the launch screen says it takes files. The whole window takes them; this is not a control. */
export const LaunchDropField = ({ holding, className }: LaunchDropFieldProps): ReactElement => (
    <div
        data-testid="launch-drop-field"
        data-holding={holding}
        className={cn(
            'daw-recess flex min-h-[112px] flex-1 flex-col items-center justify-center gap-3.5 rounded-[4px] text-text-secondary',
            '[@media(max-height:779px)]:min-h-14',
            holding && 'text-foreground outline-1 -outline-offset-1 outline-border-focus',
            className
        )}
    >
        <svg
            width="224"
            height="48"
            viewBox="0 0 224 48"
            fill="none"
            stroke="currentColor"
            aria-hidden="true"
            className={cn(
                'shrink-0 [@media(max-height:779px)]:hidden',
                holding ? 'text-lit' : 'text-label-unavailable'
            )}
        >
            <path d={WAVEFORM_PATH} strokeWidth="1.3" />
            <path d={NOTES_PATH} strokeWidth="2.6" />
        </svg>
        <p className="px-2 text-center">Drop audio or MIDI to start instantly</p>
    </div>
);
