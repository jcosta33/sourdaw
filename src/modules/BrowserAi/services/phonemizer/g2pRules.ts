// Context-sensitive ordered rewrite rules. At each position the first matching
// rule wins. Rules with longer `m` strings and/or context constraints are placed
// before shorter/unconditional ones (most-specific-first ordering).

export type G2pRule = {
    m: string; // grapheme(s) to consume at the current position
    o: string[]; // ARPAbet output ([] = silent / consume with no output)
    p?: RegExp; // left-context: matched against word.slice(0, pos)
    s?: RegExp; // right-context: matched against word.slice(pos + m.length)
};

export const G2P_RULES: readonly G2pRule[] = [
    { m: 'tch', o: ['CH'] }, // catch, watch, stretch
    { m: 'dge', o: ['JH'] }, // edge, bridge, judge

    { m: 'kn', o: ['N'], p: /^$/ }, // knife, know, knee, knight
    { m: 'wr', o: ['R'], p: /^$/ }, // write, wrong, wrap, wrist
    { m: 'gn', o: ['N'], p: /^$/ }, // gnat, gnu

    { m: 'mb', o: ['M'], s: /^$/ }, // lamb, bomb, thumb, climb
    { m: 'mn', o: ['M'], s: /^$/ }, // damn, hymn, column

    { m: 'ck', o: ['K'] }, // back, clock, duck
    { m: 'sh', o: ['SH'] }, // she, push, fish
    { m: 'ch', o: ['CH'] }, // church, each (exceptions in dict)
    { m: 'th', o: ['TH'] }, // think, path (voiced forms in dict)
    { m: 'wh', o: ['W'] }, // when, white
    { m: 'ph', o: ['F'] }, // phone, graph
    { m: 'qu', o: ['K', 'W'] }, // queen, quick, question
    { m: 'nk', o: ['NG', 'K'] }, // think, drink, bank
    { m: 'ng', o: ['NG'], s: /^(?:[^aeiou]|$)/ }, // sing, ring (before C or end)
    { m: 'ng', o: ['N', 'G'] }, // anger, single, finger (before vowel)
    { m: 'gn', o: ['N'] }, // sign, design (mid-word)
    { m: 'gh', o: [] }, // night, light, thought (silent)
    { m: 'dg', o: ['JH'], s: /^[eiy]/ }, // edge, badge, fridge

    { m: 'c', o: ['S'], s: /^[eiy]/ }, // cell, city, cycle
    { m: 'c', o: ['K'] }, // cat, cup, class
    { m: 'g', o: ['JH'], s: /^[ei]/ }, // gem, age, gentle
    { m: 'g', o: ['G'] }, // go, got, glass
    { m: 'x', o: ['G', 'Z'], p: /[aeiou]$/, s: /^[aeiou]/ }, // exact, exam
    { m: 'x', o: ['K', 'S'] }, // fox, next, flex

    { m: 'ai', o: ['EY'] }, // rain, wait, paid
    { m: 'ay', o: ['EY'] }, // day, say, play
    { m: 'au', o: ['AO'] }, // cause, haul, fault
    { m: 'aw', o: ['AO'] }, // law, saw, draw
    { m: 'ee', o: ['IY'] }, // see, tree, free
    { m: 'ea', o: ['IY'] }, // eat, mean, clean (exceptions in dict)
    { m: 'ei', o: ['EY'] }, // vein, rein (mostly in dict)
    { m: 'eu', o: ['Y', 'UW'] }, // feud, neutral
    { m: 'ew', o: ['UW'], p: /[clrbdgfstv]$/ }, // crew, flew, blew
    { m: 'ew', o: ['Y', 'UW'] }, // new, few, dew
    { m: 'ie', o: ['IY'] }, // field, piece, chief
    { m: 'oa', o: ['OW'] }, // coat, road, boat
    { m: 'oe', o: ['OW'] }, // toe, goes, foe
    { m: 'oi', o: ['OY'] }, // oil, coin, voice
    { m: 'oo', o: ['UH'], s: /^k/ }, // book, look, cook
    { m: 'oo', o: ['UW'] }, // food, moon, school
    { m: 'ou', o: ['AW'] }, // out, loud, found (exceptions in dict)
    { m: 'ow', o: ['AW'] }, // how, now, down (OW words in dict)
    { m: 'oy', o: ['OY'] }, // boy, joy, toy
    { m: 'ue', o: ['UW'] }, // blue, true, due

    // Magic-e: the match fires on the stressed vowel; look-ahead sees C+e at the
    // word boundary.
    { m: 'a', o: ['EY'], s: /^[^aeiou]+e$/ }, // make, late, came, name
    { m: 'i', o: ['AY'], s: /^[^aeiou]+e$/ }, // like, time, write, side
    { m: 'o', o: ['OW'], s: /^[^aeiou]+e$/ }, // home, note, hope, stone
    { m: 'u', o: ['UW'], s: /^[^aeiou]+e$/ }, // rule, flute, tune

    { m: 'e', o: [], s: /^$/ }, // consumed but silent at word end

    { m: 'y', o: ['Y'], p: /^$/, s: /^[aeiou]/ }, // yes, yet (initial, before vowel)
    { m: 'y', o: ['Y'], p: /^$/ }, // year, young (initial, before C)
    { m: 'y', o: ['IY'], s: /^$/ }, // happy, city, story (final)
    { m: 'y', o: ['IH'] }, // gym, system (default)

    { m: 'a', o: ['AE'] }, // cat, man, hat
    { m: 'e', o: ['EH'] }, // bed, set, men
    { m: 'i', o: ['IH'] }, // bit, sit, him
    { m: 'o', o: ['AA'] }, // hot, top, stop (GenAm "cot" vowel)
    { m: 'u', o: ['AH'] }, // but, cut, run

    { m: 'b', o: ['B'] },
    { m: 'd', o: ['D'] },
    { m: 'f', o: ['F'] },
    { m: 'h', o: ['HH'] },
    { m: 'j', o: ['JH'] },
    { m: 'k', o: ['K'] },
    { m: 'l', o: ['L'] },
    { m: 'm', o: ['M'] },
    { m: 'n', o: ['N'] },
    { m: 'p', o: ['P'] },
    { m: 'q', o: ['K'] },
    { m: 'r', o: ['R'] },
    { m: 's', o: ['S'] },
    { m: 't', o: ['T'] },
    { m: 'v', o: ['V'] },
    { m: 'w', o: ['W'] },
    { m: 'z', o: ['Z'] },
];
