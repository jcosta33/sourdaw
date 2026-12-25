import { type ReactElement } from 'react';

import { type Announcement } from '#/utils/UI/useAnnouncement';

/** A polite live region that reads each announcement, the same words as the last one too. */
export const StatusAnnouncement = ({ announcement }: { announcement: Announcement }): ReactElement => (
    <p role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {/* A region is told of new nodes, not of a text set to what it already is. */}
        <span key={announcement.count}>{announcement.text}</span>
    </p>
);
