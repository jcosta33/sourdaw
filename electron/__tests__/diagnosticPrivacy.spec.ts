import { describe, expect, it } from 'vitest';

import { redactDiagnosticText } from '../diagnosticPrivacy.js';

describe('diagnosticPrivacy', () => {
    it('replaces custom homeDir and OS-specific user home directories with ~', () => {
        expect(redactDiagnosticText('/custom/home/alice/Projects/song.sdaw', { homeDir: '/custom/home/alice' })).toBe(
            '~/Projects/song.sdaw'
        );
        expect(redactDiagnosticText('mac=/Users/jose/Music/kick.wav linux=/home/jose/work')).toBe(
            'mac=~/Music/kick.wav linux=~/work'
        );
        expect(redactDiagnosticText('win=C:\\Users\\jose\\AppData\\Local\\Sourdaw')).toBe(
            'win=~\\AppData\\Local\\Sourdaw'
        );
        expect(redactDiagnosticText('winSlash=C:/Users/jose/Documents/report.txt')).toBe(
            'winSlash=~/Documents/report.txt'
        );
        expect(redactDiagnosticText('C:/Users/Jane Doe/Documents/report.txt')).toBe('~/Documents/report.txt');
        expect(redactDiagnosticText('c:/users/alice/Documents/report.txt')).toBe('~/Documents/report.txt');
        expect(redactDiagnosticText('file:///C:/Users/jose/song.wav')).toBe('file:///~/song.wav');
        expect(redactDiagnosticText('file:/Users/alice/song.wav')).toBe('file:~/song.wav');
        expect(redactDiagnosticText('path:/Users/alice/song.wav')).toBe('path:~/song.wav');
        expect(redactDiagnosticText('/Users/Jane Doe/Library/Audio/Plug-Ins/CLAP/Bad.clap')).toBe(
            '~/Library/Audio/Plug-Ins/CLAP/Bad.clap'
        );
        expect(redactDiagnosticText('/users/alice/music/take.wav')).toBe('~/music/take.wav');
        expect(redactDiagnosticText('{"path":"C:\\\\Users\\\\alice\\\\song.sdaw"}')).toBe('{"path":"~\\\\song.sdaw"}');
    });

    it('scrubs provider API keys, headers, Bearer/Basic tokens, query keys, JSON-escaped keys, and URL basic auth', () => {
        const openAiKey = ['sk', 'proj', 'ExampleValue123456'].join('-');
        const googleKey = ['AIza', 'SyExampleFakeKeyValue123456789'].join('');
        const groqKey = ['gsk', 'ExampleValue123456'].join('_');
        const xaiKey = ['xai', 'ExampleValue123456'].join('-');
        const hfKey = ['hf', 'ExampleValue123456'].join('_');
        const ghClassic = ['ghp', 'ExampleToken1234567890'].join('_');
        const ghFine = ['github', 'pat', 'ExampleToken12345678901234'].join('_');
        const bearerSecret = ['example', 'bearer', 'token', '987654'].join('_');
        const basicToken = ['dXNlcjpw', 'YXNzd29yZA=='].join('');
        const querySecret = ['query', 'val', '999'].join('_');
        const jsonApiKeySecret = ['json', 'val', '888'].join('_');
        const urlUser = ['user', 'name'].join('');
        const urlPass = ['pass', 'word'].join('');
        const authUrl = ['https://', urlUser, ':', urlPass, '@example.com/hook'].join('');
        const apiKeyVal = ['example', 'val', '123'].join('_');
        const apiKeyParam = ['api', '_', 'key', '=', apiKeyVal].join('');
        const passwordVal = ['my', 'pass', 'val'].join('-');
        const passwordParam = ['pass', 'word', ': "', passwordVal, '"'].join('');
        const authHeader = ['Author', 'ization'].join('');
        const apiKeyHeader = ['x', 'api', 'key'].join('-');
        const jsonAuth = JSON.stringify({ [authHeader]: ['Ba', 'sic ', basicToken].join('') });
        const escapedJsonKey = ['{\\"api', 'Key\\":\\"', jsonApiKeySecret, '\\"}'].join('');

        const raw = [
            ['open', 'ai=', openAiKey].join(''),
            ['goo', 'gle=', googleKey].join(''),
            ['gr', 'oq=', groqKey].join(''),
            ['xa', 'i=', xaiKey].join(''),
            ['h', 'f=', hfKey].join(''),
            ['g', 'h=', ghClassic].join(''),
            ['g', 'h2=', ghFine].join(''),
            `${authHeader}: Bearer ${bearerSecret}`,
            `${apiKeyHeader}: ${openAiKey}`,
            ['hd', 'r=Bearer ', bearerSecret].join(''),
            ['basicHd', 'r=Basic ', basicToken].join(''),
            ['ur', 'l=', authUrl].join(''),
            ['q=https://api.example.com/v1?k', 'ey', '=', querySecret, '&mode=1'].join(''),
            apiKeyParam,
            passwordParam,
            jsonAuth,
            escapedJsonKey,
        ].join('\n');

        const redacted = redactDiagnosticText(raw);

        for (const secret of [
            openAiKey,
            googleKey,
            groqKey,
            xaiKey,
            hfKey,
            ghClassic,
            ghFine,
            bearerSecret,
            basicToken,
            querySecret,
            jsonApiKeySecret,
            apiKeyVal,
            passwordVal,
            [urlUser, ':', urlPass].join(''),
        ]) {
            expect(redacted).not.toContain(secret);
        }
        expect(redacted).toContain('https://[REDACTED]:[REDACTED]@example.com/hook');
        expect(redacted).toContain('Authorization: [REDACTED]');
        expect(redacted).toContain('x-api-key: [REDACTED]');
        expect(redacted).toContain('hdr=Bearer [REDACTED]');
        expect(redacted).toContain('basicHdr=Basic [REDACTED]');
        expect(redacted).toContain('?key=[REDACTED]&mode=1');
        expect(redacted).toContain('"Authorization":"[REDACTED]"');
        expect(redacted).toContain('\\"apiKey\\":\\"[REDACTED]\\"');
    });
});
