import { type ReactElement } from 'react';

import { type NoteBlob } from '#/modules/Knead/stores';

import { describeKneadPitch } from './kneadEditorModel';

const READOUT_CLASS_NAME =
    'pointer-events-none absolute right-3 top-12 z-10 flex w-fit flex-wrap items-center gap-x-3 gap-y-1 rounded border border-border bg-surface-base/90 px-2 py-1 text-[10px] leading-none text-foreground shadow-sm';

const IDLE_MESSAGE = 'Hover, focus, or drag a note to read its detected and target pitch.';

export const KneadPitchReadout = ({ blob }: { blob: NoteBlob | undefined }): ReactElement => {
    const description = blob ? describeKneadPitch(blob) : null;

    return (
        <div
            id="knead-pitch-readout"
            aria-live="polite"
            aria-atomic="true"
            className={description ? READOUT_CLASS_NAME : 'sr-only'}
            style={description ? { maxWidth: 'calc(100% - 1.5rem)' } : undefined}
        >
            {description ? (
                <>
                    <span>Detected {description.detected}</span> <span>Target {description.target}</span>{' '}
                    <span>Shift {description.shift}</span>
                </>
            ) : (
                IDLE_MESSAGE
            )}
        </div>
    );
};
