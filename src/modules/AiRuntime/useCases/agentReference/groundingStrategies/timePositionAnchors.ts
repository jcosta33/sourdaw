/** The words that make an anchor a place on the timeline: "at the end", "in the selection", "after the fill". */
const ANCHOR_LEAD = String.raw`(?:at|from|to|until|till|after|before|by|since|through|thru|past|around|near|between|towards?|up\s+to|in|on|within|inside|across|over|during|for|throughout)`;

/** The narrower words that make "here" or "now" a place rather than a manner: "from here", never "for now". */
const DEICTIC_LEAD = String.raw`(?:from|until|till|after|before|since|up\s+to|starting)`;

const DETERMINER = String.raw`(?:(?:the|this|that|my|our|your)\s+)?`;

/** The word that picks one of several anchors of a kind: "the next marker", "the last fill". */
const ANCHOR_ORDINAL = String.raw`(?:(?:next|previous|prior|last|first|final|nearest|current|left|right)\s+)?`;

/** What an end of the song may be an end of: "the end of the song". */
const SONG_WHOLE = String.raw`(?:\s+of\s+(?:the\s+)?(?:song|track|arrangement|project|session|tune|timeline))?`;

function anchor(nouns: string): string {
    return String.raw`${ANCHOR_LEAD}\s+${DETERMINER}${ANCHOR_ORDINAL}(?:${nouns})`;
}

/**
 * Every way a request names a place on the timeline in words rather than figures, one family per kind of
 * position a DAW keeps: the playhead, here and now, the selection, the loop, an end of the song, a marker or
 * locator, and a musical event. Each is written with the word that makes it a time ("at the end", "from here"),
 * so the same noun naming something else ("end the session", "on top of it") is none. Object names are blanked
 * before the table is read, so "the From The Top clip" names a clip. The time-phrase guard reads positions in
 * words through this one table, so a family missing here is a position the guard lets pass.
 */
export const TIME_POSITION_ANCHORS = [
    {
        family: 'playhead',
        pattern: anchor(
            String.raw`play\s*head|(?:play\s+|edit\s+)?cursor|insertion\s+point|(?:song|play|transport|current)\s+position`
        ),
    },
    {
        family: 'here-and-now',
        pattern: String.raw`${DEICTIC_LEAD}\s+(?:now|here|there|(?:this|that)\s+point)(?:\s+on(?:wards?)?)?`,
    },
    {
        family: 'selection',
        pattern: anchor(
            String.raw`(?:time\s+)?selection|(?:selected|highlighted)\s+(?:range|region|area|time|bars?|beats?|part|portion|stretch|section)`
        ),
    },
    {
        family: 'loop',
        pattern: anchor(
            String.raw`(?:loop(?:ed)?|cycle|punch(?:[-\s]?(?:in|out))?)(?:\s+(?:region|range|area|section|bounds|points?|brace|part|start|end))?`
        ),
    },
    {
        family: 'song-boundary',
        pattern: String.raw`${ANCHOR_LEAD}\s+(?:${DETERMINER}${ANCHOR_ORDINAL}(?:very\s+)?(?:start|beginning|end|ending|finish)|the\s+(?:very\s+)?top|the\s+rest)${SONG_WHOLE}`,
    },
    {
        family: 'marker',
        pattern: anchor(String.raw`(?:markers?|locators?|cue\s+points?|cues?)(?:\s+\p{Nd}+)?`),
    },
    {
        family: 'musical-event',
        pattern: anchor(String.raw`fills?|pickups?|count[-\s]?ins?|upbeats?|turnarounds?|lead[-\s]?ins?`),
    },
] as const;
