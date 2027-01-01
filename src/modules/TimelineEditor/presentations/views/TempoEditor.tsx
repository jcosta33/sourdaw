import { type ReactElement } from 'react';

import { useTempoEditorState } from '../hooks/useTempoEditorState';

import { describeTempoField } from './describeTempoField';
import { TempoBpmReadout } from './TempoBpmReadout';
import { TimeSignatureReadout } from './TimeSignatureReadout';

/** The BPM and time-signature columns of the transport readouts, each opening its own popover. */
export const TempoEditor = ({ popoverSideOffset }: { popoverSideOffset?: number }): ReactElement => {
    const time = useTempoEditorState();

    return (
        <div className="flex shrink-0 items-center gap-[18px]">
            {/*
             * The lock arriving is a status message, and it was not one. The badge
             * beside the field names the reason but is referenced by nothing, and
             * `aria-readonly` flipping is not announced — so a screen-reader,
             * magnifier or voice-control user got a field that silently stopped
             * responding while its number silently changed. `aria-valuenow` is not
             * the signal: it already moves every animation frame off the playhead,
             * measured at 146/142/138/134/130/126 across six frames inside a ramp
             * with no drag at all, so the abort's revert is indistinguishable from
             * tracking. WCAG 4.1.3. It stays here, outside the popover, so it is
             * mounted when the lock arrives with the popover closed. Same `sr-only`
             * status pattern as `TransportControls`.
             */}
            <span className="sr-only" aria-live="polite" role="status">
                {describeTempoField(time.tempoField).status}
            </span>
            <TempoBpmReadout time={time} popoverSideOffset={popoverSideOffset} />
            <TimeSignatureReadout time={time} popoverSideOffset={popoverSideOffset} />
        </div>
    );
};
