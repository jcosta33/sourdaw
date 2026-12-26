import { type ReactElement } from 'react';

import { DawHeaderBand } from '#/components/daw/DawHeaderBand';

/** Section header with subtle border. Used by device-layout components. */
export const SectionHeader = ({ title }: { title: string }): ReactElement => (
    <DawHeaderBand compact placement="inPanel" title={title} />
);
