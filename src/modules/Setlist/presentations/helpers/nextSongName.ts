import { type SetlistItem } from '../../stores/setlistStore';

/** "Song N", with the lowest N that no song in the set is called, so no two rows name their keys alike. */
export const nextSongName = (items: readonly SetlistItem[]): string => {
    const taken = new Set(items.map((item) => item.name));

    let number = 1;
    while (taken.has(`Song ${number}`)) {
        number += 1;
    }

    return `Song ${number}`;
};
