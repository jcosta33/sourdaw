/**
 * Service: phonemizer for DiffSinger SVS.
 *
 * Converts English lyrics to CMU ARPAbet phoneme sequences, then to
 * DiffSinger phoneme token IDs.
 *
 * 1. Exception dictionary of function words, irregular pronunciations, and
 *    words the G2P engine cannot derive correctly.
 * 2. G2P rule engine with context-sensitive ordered rewrite rules covering
 *    English spelling patterns, including out-of-vocabulary words and invented
 *    lyrics.
 * 3. phonemize() splits lyrics → exception dict → G2P engine → DiffSinger
 *    phoneme-ID sequence.
 *
 * Phoneme conventions: CMU ARPAbet without stress digits (AA, AE, AH …).
 * SP / AP silence tokens are inserted by phonemize(); the dict and rule
 * engine never emit them.
 *
 * All exports are API-stable.
 */

import { CONTENT_AND_IRREGULAR_EXCEPTIONS } from './phonemizer/contentAndIrregularExceptions';
import { FUNCTION_AND_VERB_EXCEPTIONS } from './phonemizer/functionAndVerbExceptions';
import { G2P_RULES } from './phonemizer/g2pRules';

// Covers function words, common irregular verbs and forms, high-frequency content
// words, and words whose pronunciation the G2P engine cannot derive from spelling
// alone (silent letters, ough/augh, o→AH shifts, etc.).
const EXCEPTION_DICT: Record<string, string[]> = {
    ...FUNCTION_AND_VERB_EXCEPTIONS,
    ...CONTENT_AND_IRREGULAR_EXCEPTIONS,
};

function applyG2p(word: string): string[] {
    const phonemes: string[] = [];
    let pos = 0;
    while (pos < word.length) {
        let matched = false;
        for (const rule of G2P_RULES) {
            if (!word.startsWith(rule.m, pos)) {
                continue;
            }
            const left = word.slice(0, pos);
            const right = word.slice(pos + rule.m.length);
            if (rule.p && !rule.p.test(left)) {
                continue;
            }
            if (rule.s && !rule.s.test(right)) {
                continue;
            }
            phonemes.push(...rule.o);
            pos += rule.m.length;
            matched = true;
            break;
        }
        if (!matched) {
            // Unmapped character — emit a schwa for any letter, skip otherwise.
            const ch = word[pos]!;
            if (/[a-z]/.test(ch)) {
                phonemes.push('AH');
            }
            pos++;
        }
    }
    return phonemes;
}

type PhonemizeInput = {
    lyrics: string;
    /** Voicebank phoneme → token ID mapping */
    phonemeToId: Record<string, number>;
    /** Silence token ID (default 0) */
    silenceId?: number;
    language?: 'en';
};

type PhonemizeOutput = {
    tokenIds: number[];
    phonemes: string[];
    /**
     * Number of phonemes per word-unit, including SP separator units.
     * sum(wordDiv) === tokenIds.length — required for the linguistic encoder's word_div tensor.
     * Structure: [1(SP), w1_phones, 1(SP), w2_phones, ..., wN_phones, 1(SP)]
     */
    wordDiv: number[];
    /**
     * Parallel to wordDiv — true if that word-unit is an SP silence token.
     * Used by the caller to assign frame durations: SP units get 1 frame, content
     * words get the duration of their corresponding note.
     */
    wordIsSp: boolean[];
};

function getPhonemes(word: string): string[] {
    const lower = word.toLowerCase();
    const entry = EXCEPTION_DICT[lower];
    if (entry) {
        return entry;
    }
    return applyG2p(lower);
}

/**
 * Convert lyrics to DiffSinger-compatible phoneme token IDs.
 *
 * Inserts SP (silence) tokens at word boundaries and at the start/end of the
 * sequence. Token IDs come from the voicebank's phoneme mapping; any phoneme not
 * in the map falls back to silenceId.
 */
export function phonemize({
    lyrics,
    phonemeToId,
    silenceId = 0,
    language: _language = 'en',
}: PhonemizeInput): PhonemizeOutput {
    const words = lyrics
        .toLowerCase()
        .split(/[\s,.\-!?;:'"()[\]]+/)
        .filter((w) => w.length > 0);

    if (words.length === 0) {
        return { tokenIds: [silenceId], phonemes: ['SP'], wordDiv: [1], wordIsSp: [true] };
    }

    const allPhonemes: string[] = [];
    const wordDiv: number[] = [];
    const wordIsSp: boolean[] = [];

    allPhonemes.push('SP');
    wordDiv.push(1);
    wordIsSp.push(true);

    for (let idx = 0; idx < words.length; idx++) {
        const wordPhones = getPhonemes(words[idx]!);
        wordDiv.push(wordPhones.length);
        wordIsSp.push(false);
        allPhonemes.push(...wordPhones);

        if (idx < words.length - 1) {
            allPhonemes.push('SP');
            wordDiv.push(1);
            wordIsSp.push(true);
        }
    }

    allPhonemes.push('SP');
    wordDiv.push(1);
    wordIsSp.push(true);

    const tokenIds = allPhonemes.map((ph) => {
        const id = phonemeToId[ph];
        return id !== undefined ? id : silenceId;
    });

    return { tokenIds, phonemes: allPhonemes, wordDiv, wordIsSp };
}

/**
 * Parse DiffSinger phoneme-map text into a phoneme → token ID map.
 * Format: one phoneme per line; index = line number.
 */
export function parsePhonemesTxt(content: string): Record<string, number> {
    const lines = content
        .split('\n')
        .map((length) => length.trim())
        .filter((length) => length.length > 0);
    const map: Record<string, number> = {};
    for (let index = 0; index < lines.length; index++) {
        map[lines[index]!] = index;
    }
    return map;
}
