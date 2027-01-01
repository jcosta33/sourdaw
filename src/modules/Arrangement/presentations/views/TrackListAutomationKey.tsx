/** The band's key that shows or hides the inline automation rows. */

import { type ReactElement, type Ref } from 'react';

import { AutomationMark } from '#/components/daw/AutomationMark';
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
            <AutomationMark className="size-4" strokeWidth={1.8} />
        </TrackListBandKey>
    );
};
