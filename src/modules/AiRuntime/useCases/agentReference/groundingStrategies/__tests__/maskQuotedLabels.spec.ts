import { describe, expect, it } from 'vitest';

import { maskQuotedLabels } from '../maskQuotedLabels';

describe('maskQuotedLabels', () => {
    it.each([
        ["Make 'em louder than the 'Keys' track", "Make 'em louder than the '    ' track"],
        ["Make the drums louder, 'cause the mix is dull", "Make the drums louder, 'cause the mix is dull"],
        ["Mute 'em and the drums' bus", "Mute 'em and the drums' bus"],
        [
            "Make the drums louder, 'cause the drums' level is low",
            "Make the drums louder, 'cause the drums' level is low",
        ],
        ["rock 'n' roll the bass", "rock ' ' roll the bass"],
        ["Make the 'Round Robin' track louder", "Make the '           ' track louder"],
        ["Make the 'Cos' track louder", "Make the '   ' track louder"],
        ["Make the 'Twas' track louder", "Make the '    ' track louder"],
        ["Make the 'Round Keys' track louder", "Make the '          ' track louder"],
        ["Make the 'Round Drums' track louder", "Make the '           ' track louder"],
        ["Mute 'Cos' track", "Mute '   ' track"],
        ["Mute 'Round Keys' track", "Mute '          ' track"],
        ["Please mask 'Round Drums' now", "Please mask '           ' now"],
        ["Mute 'Round the Drums' track", "Mute '               ' track"],
        ["Please mask 'Round the Keys' now", "Please mask '              ' now"],
        ["Make 'em Keys' track louder", "Make '       ' track louder"],
        ["Make 'cause Keys' track louder", "Make '          ' track louder"],
        ["Mute the 'Till Dawn!' track", "Mute the '          ' track"],
        ["Make the 'Round Robin.' track louder", "Make the '            ' track louder"],
        ["Make the 'Kay?' track louder", "Make the '    ' track louder"],
        ["Make the 'N' track louder", "Make the ' ' track louder"],
        [
            "Add a track called 'Till Dawn and Dusk' and mute the drums",
            "Add a track called '                  ' and mute the drums",
        ],
        ["Make the 'Round' track louder", "Make the '     ' track louder"],
        ["Make the 'Kay' track and the 'Keys' track louder", "Make the '   ' track and the '    ' track louder"],
        ["Don't make 'em louder than the 'Keys' track", "Don't make 'em louder than the '    ' track"],
        ["Make 'em louder than 'Keys'", "Make 'em louder than '    '"],
        ["'Keys'", "'    '"],
        ["the 'Lead Vocal' track", "the '          ' track"],
        ["don't touch Keys", "don't touch Keys"],
        ['"Keys"', '"    "'],
        ['‘Keys’ and “Lead”', '‘    ’ and “    ”'],
    ])('masks only real quotations in %s', (value, expected) => {
        expect(maskQuotedLabels(value)).toBe(expected);
    });
});
