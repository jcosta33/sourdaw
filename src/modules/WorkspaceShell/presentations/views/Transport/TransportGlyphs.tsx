import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

const PLAY_GLYPH = 'M8 4.8v14.4L19.5 12z';
const PAUSE_GLYPH = 'M7 5h3.6v14H7zM13.4 5H17v14h-3.6z';

export const PlayGlyph = ({ playing }: { playing: boolean }): ReactElement => (
    <svg className="size-[17px]" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d={playing ? PAUSE_GLYPH : PLAY_GLYPH} />
    </svg>
);

export const StopGlyph = (): ReactElement => (
    <svg
        className="size-4 forced-colors:text-[ButtonText]"
        viewBox="0 0 24 24"
        fill="currentColor"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
        aria-hidden="true"
    >
        <rect x="6" y="6" width="12" height="12" rx="1.5" />
    </svg>
);

/** The Record circle of the transport only: the arm keys keep their ring. */
export const RecordGlyph = ({ recording }: { recording: boolean }): ReactElement => (
    <svg
        className={cn(
            'size-4 stroke-record-outline forced-colors:stroke-[ButtonText]',
            recording
                ? 'fill-lamp-record forced-colors:fill-[ButtonText]'
                : 'fill-record-rest forced-colors:fill-transparent'
        )}
        viewBox="0 0 24 24"
        strokeWidth="1.8"
        aria-hidden="true"
    >
        <circle cx="12" cy="12" r="7" />
    </svg>
);
