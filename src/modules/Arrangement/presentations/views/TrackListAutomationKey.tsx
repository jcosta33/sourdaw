/** The band's key that shows or hides the inline automation rows. */

import { type ReactElement, type Ref } from 'react';

import { useStoreSelector } from '#/infra/store/useStoreSelector';

import { timelineEditingStore } from '../../stores/timelineEditingStore';
import { toggleInlineAutomation } from '../../useCases/timelineEditing/toggleInlineAutomation';

import { TrackListBandKey } from './TrackListBandKey';

type TrackListAutomationKeyProps = {
    /** The master's bars stay clear of this key. */
    ref: Ref<HTMLButtonElement>;
};

export const TrackListAutomationKey = ({ ref }: TrackListAutomationKeyProps): ReactElement => {
    const isInlineAutomationVisible = useStoreSelector(
        timelineEditingStore,
        (state) => state?.automationVisibility === 'overlay'
    );

    return (
        <TrackListBandKey
            ref={ref}
            aria-label="Inline automation"
            tooltip="Inline automation"
            aria-pressed={isInlineAutomationVisible}
            onClick={toggleInlineAutomation}
        >
            <svg
                viewBox="0 0 24 24"
                className="size-4"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.8}
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
            >
                <path d="M3 17l6-8 5 5 7-9" />
            </svg>
        </TrackListBandKey>
    );
};
