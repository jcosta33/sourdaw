import { type ReactElement } from 'react';

import { TRACK_COLOR_SWATCHES } from '#/components/daw/colorPresets';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { type Track } from '../../../models/TrackViewTypes';

import { InspectorFoldRow } from './InspectorFoldRow';

type TrackColorProps = {
    track: Track;
};

export const TrackColorSwatches = ({ track }: TrackColorProps): ReactElement => (
    <Row align="stretch" wrap gap={1}>
        {TRACK_COLOR_SWATCHES.map(({ value, label }) => (
            <Button
                variant="bare"
                size="bare"
                type="button"
                key={value}
                className="size-4.5 rounded-[3px] transition-transform hover:scale-125"
                style={{
                    backgroundColor: value,
                    boxShadow:
                        value === track.color
                            ? 'inset 0 0 0 1.5px var(--color-text-primary), inset 0 0 0 4px var(--color-surface-panel)'
                            : 'none',
                }}
                onClick={() => {
                    void executeUserAppAction({
                        type: 'setTrackColor',
                        payload: { trackId: track.id, color: value },
                    });
                }}
                aria-pressed={value === track.color}
                aria-label={label}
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
