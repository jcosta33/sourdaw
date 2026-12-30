import { type ReactElement } from 'react';

// Two words written as one, too wide together for a pad or a mixer strip.
const JOINED_WORDS = /wood(?=block)/iu;

/** A pad's name, with a place to break between the joined words. Its text stays the name as written. */
export const PadName = ({ name }: { name: string }): ReactElement => {
    const first = JOINED_WORDS.exec(name);
    if (!first) {
        return <>{name}</>;
    }
    const end = first.index + first[0].length;

    return (
        <>
            {name.slice(0, end)}
            <wbr />
            {name.slice(end)}
        </>
    );
};
