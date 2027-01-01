import { type ReactElement } from 'react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { TRACK_COLOR_PRESETS } from '#/utils/UI/colorPresets';

import { type Track } from '../../../models/TrackViewTypes';

import { InspectorFoldRow } from './InspectorFoldRow';

type TrackColorProps = {
    track: Track;
};

export const TrackColorSwatches = ({ track }: TrackColorProps): ReactElement => (
    <Row align="stretch" wrap gap={1}>
        {TRACK_COLOR_PRESETS.map((context) => (
            <Button
                variant="bare"
                size="bare"
                type="button"
                key={context}
                className="size-4 rounded border border-border transition-transform hover:scale-125"
                style={{
                    backgroundColor: context,
                    outline: context === track.color ? '2px solid white' : 'none',
                    outlineOffset: '1px',
                }}
                onClick={() => {
                    void executeUserAppAction({
                        type: 'setTrackColor',
                        payload: { trackId: track.id, color: context },
                    });
                }}
                aria-pressed={context === track.color}
                aria-label={`Set color ${context}`}
            />
        ))}
    </Row>
);

/** The master's colour is fixed, so it has no row. */
export const TrackColorSection = ({ track }: TrackColorProps): ReactElement | null => {
    if (track.kind === 'master') {
        return null;
    }
    return (
        <InspectorFoldRow name="Color">
            <TrackColorSwatches track={track} />
        </InspectorFoldRow>
    );
};
