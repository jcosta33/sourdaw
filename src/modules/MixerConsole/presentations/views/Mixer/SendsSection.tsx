import { type ReactElement, useId } from 'react';

import { listSendDestinations } from '#/modules/Arrangement/useCases';

import { type Track } from '../../../models/TrackViewTypes';
import { useTracks } from '../../hooks/useTracks';

import { SendRow } from './sends/SendRow';

type SendsSectionProps = {
    track: Track;
};

/** A strip's sends: a row for each bus the track may feed. */
export const SendsSection = ({ track }: SendsSectionProps): ReactElement => {
    const headingId = useId();
    const { tracks } = useTracks();
    const buses = listSendDestinations(track.id, tracks);

    return (
        // It keeps its height, so a long list scrolls the column beside the strip.
        <section aria-labelledby={headingId} className="flex w-full shrink-0 flex-col">
            <div className="mb-0.5 flex h-4 items-center">
                <h3 id={headingId} className="text-[11px] leading-[14px] font-normal text-text-tertiary">
                    Sends
                </h3>
            </div>
            {buses.length === 0 ? <span className="text-[11px] leading-5 text-choice-idle">None</span> : null}
            {buses.map((bus) => (
                <SendRow
                    key={`${track.id}:${bus.id}`}
                    trackId={track.id}
                    bus={bus}
                    send={track.sends.find((state) => state.busId === bus.id)}
                />
            ))}
        </section>
    );
};
