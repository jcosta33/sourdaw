import { describe, expect, it } from 'vitest';

import { maskQuotedTextContents, readQuotedTexts, scanPromptQuotedText } from '../promptQuotedText';

describe('prompt quoted text', () => {
    it.each([
        ["Make it warmer, don't touch the bass, it's fine", []],
        ["Don't boost the vocal's highs, make the mix punchier", []],
        ["warm up the vocals' reverb and the drums' tone", []],
        ["don't make 'em louder than 'Keys'", ['Keys']],
        ["give it a 7\" vinyl feel and mute 'Banjo'", ['Banjo']],
        ['mute "Joe\'s Bass" now', ["Joe's Bass"]],
        ["mute 'Joe's Bass' now", ["Joe's Bass"]],
        ['mute “Joe’s Bass” now', ['Joe’s Bass']],
        ['blend \'Keys\' with "Pad", then “Lead”, then "Keys" again', ['Keys', 'Pad', 'Lead']],
        ['rename it to "" or \'\' or “”', []],
        ["don’t boost the “Horn”, it’s loud; don’t touch 'Keys'", ['Horn', 'Keys']],
        ['don’t mute ‘Banjo’', []],
        ['keep the ‘old "Bass" take’ quiet', ['Bass']],
    ])('reads the quoted names in %s', (value, expected) => {
        expect(readQuotedTexts(value)).toEqual(expected);
    });

    it.each([
        ['"Selected Clip"', '"             "'],
        ['“Selected Clip”', '“             ”'],
        ["'Drummer's Selected Clip'", "'                       '"],
        ['‘Drummer’s Selected Clip’', '‘                       ’'],
    ])('masks the complete quoted contents of %s', (value, expected) => {
        const result = scanPromptQuotedText(value);

        expect(result).toEqual({ complete: true, maskedText: expected });
        expect(result.maskedText.length).toBe(value.length);
        expect(result.maskedText).not.toContain('Selected Clip');
    });

    it('keeps an unquoted apostrophe as ordinary name content', () => {
        expect(maskQuotedTextContents("rename Drummer's Cut")).toBe("rename Drummer's Cut");
    });

    it('preserves UTF-16 offsets while masking astral quoted content', () => {
        const value = 'rename “🎸 Selected Clip” to Intro';
        const result = scanPromptQuotedText(value);

        expect(result.complete).toBe(true);
        expect(result.maskedText.length).toBe(value.length);
        expect(result.maskedText.indexOf(' to Intro')).toBe(value.indexOf(' to Intro'));
    });

    it('reports an incomplete quoted span while keeping its contents masked', () => {
        const result = scanPromptQuotedText('leave ‘Drummer’s Selected Clip unchanged');

        expect(result.complete).toBe(false);
        expect(result.maskedText).toHaveLength('leave ‘Drummer’s Selected Clip unchanged'.length);
        expect(result.maskedText).toMatch(/^leave ‘ +$/u);
    });

    it.each([
        ["Make 'em louder than the 'Keys' track", true, "Make 'em louder than the '    ' track"],
        ["Make the drums louder, 'cause the mix is dull", true, "Make the drums louder, 'cause the mix is dull"],
        ["Mute 'em and the drums' bus", true, "Mute 'em and the drums' bus"],
        [
            "Make the drums louder, 'cause the drums' level is low",
            true,
            "Make the drums louder, 'cause the drums' level is low",
        ],
        ["rock 'n' roll the bass", true, "rock ' ' roll the bass"],
        ["'til the chorus, keep the vocal", true, "'til the chorus, keep the vocal"],
        ["make 'em brighter", true, "make 'em brighter"],
        ["Make 'Em louder", true, "Make 'Em louder"],
        ["'Keys'", true, "'    '"],
        ["the 'Lead Vocal' track", true, "the '          ' track"],
        ["the 'emerald' pad", true, "the '       ' pad"],
        ["don't touch the kick's tail on the drums' bus", true, "don't touch the kick's tail on the drums' bus"],
        ["'Keys", false, "'    "],
        ["'Til Dawn'", true, "'        '"],
        ["Make the 'Round Robin' track louder", true, "Make the '           ' track louder"],
        ["Make the 'Cos' track louder", true, "Make the '   ' track louder"],
        ["Make the 'Twas' track louder", true, "Make the '    ' track louder"],
        ["Make the 'Round Keys' track louder", true, "Make the '          ' track louder"],
        ["Make the 'Round Drums' track louder", true, "Make the '           ' track louder"],
        ["Mute 'Cos' track", true, "Mute '   ' track"],
        ["Mute 'Round Keys' track", true, "Mute '          ' track"],
        ["Please mask 'Round Drums' now", true, "Please mask '           ' now"],
        ["Mute 'Round the Drums' track", true, "Mute '               ' track"],
        ["Please mask 'Round the Keys' now", true, "Please mask '              ' now"],
        ["Make 'em Keys' track louder", true, "Make '       ' track louder"],
        ["Make 'cause Keys' track louder", true, "Make '          ' track louder"],
        ["Mute the 'Till Dawn!' track", true, "Mute the '          ' track"],
        ["Make the 'Round Robin.' track louder", true, "Make the '            ' track louder"],
        ["Make the 'Kay?' track louder", true, "Make the '    ' track louder"],
        ["Make the 'N' track louder", true, "Make the ' ' track louder"],
        [
            "Add a track called 'Till Dawn and Dusk' and mute the drums",
            true,
            "Add a track called '                  ' and mute the drums",
        ],
        ["Make the 'Round' track louder", true, "Make the '     ' track louder"],
        ["Make the 'Kay' track and the 'Keys' track louder", true, "Make the '   ' track and the '    ' track louder"],
        ["Make 'em louder than 'Keys'", true, "Make 'em louder than '    '"],
        ["Make the 'Till' track louder", true, "Make the '    ' track louder"],
        ['"Til Dawn"', true, '"        "'],
        ['‘Til Dawn’', true, '‘        ’'],
    ])('reads a word-initial elision as part of the word in %s', (value, complete, expected) => {
        expect(scanPromptQuotedText(value)).toEqual({ complete, maskedText: expected });
    });
});
