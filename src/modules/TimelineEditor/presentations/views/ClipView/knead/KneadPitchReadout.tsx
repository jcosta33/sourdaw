import { type ReactElement } from 'react';

import { type NoteBlob } from '#/modules/Knead/stores';

import { describeKneadPitch } from './kneadEditorModel';

const IDLE_MESSAGE = 'Hover, focus, or drag a note to read its detected and target pitch.';

export const KneadPitchReadout = ({ blob }: { blob: NoteBlob | undefined }): ReactElement => {
    const description = blob ? describeKneadPitch(blob) : null;

    return (
        <div id="knead-pitch-readout" aria-live="polite" aria-atomic="true" className="sr-only">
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
