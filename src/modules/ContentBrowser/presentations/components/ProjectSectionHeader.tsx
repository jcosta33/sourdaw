import { type ReactElement } from 'react';

import { DawHeaderBand } from '#/components/daw/DawHeaderBand';

/** Section header with subtle border. Used by the Project browser tab. */
export const SectionHeader = ({ title }: { title: string }): ReactElement => (
    <DawHeaderBand compact placement="inPanel" className="px-2" title={title} />
);
