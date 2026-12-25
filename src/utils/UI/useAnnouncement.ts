import { useState } from 'react';

/** What a `StatusAnnouncement` reads out; the count tells one announcement from the next. */
export type Announcement = { text: string; count: number };

export const useAnnouncement = () => {
    const [announcement, setAnnouncement] = useState<Announcement>({ text: '', count: 0 });
    const announce = (text: string): void => {
        setAnnouncement((previous) => ({ text, count: previous.count + 1 }));
    };
    return { announcement, announce };
};
