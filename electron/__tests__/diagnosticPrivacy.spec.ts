import { describe, expect, it } from 'vitest';

import { redactDiagnosticPath, redactDiagnosticText } from '../diagnosticPrivacy.js';

describe('diagnosticPrivacy', () => {
    it('replaces custom homeDir and OS-specific user home directories with ~', () => {
        expect(redactDiagnosticPath('/custom/home/alice/Projects/song.sdaw', '/custom/home/alice')).toBe(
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
        expect(redactDiagnosticText('/Users/Jane Doe/Library/Audio/Plug-Ins/CLAP/Bad.clap')).toBe(
            '~/Library/Audio/Plug-Ins/CLAP/Bad.clap'
        );
        expect(redactDiagnosticText('/users/alice/music/take.wav')).toBe('~/music/take.wav');
        expect(redactDiagnosticText('{"path":"C:\\\\Users\\\\alice\\\\song.sdaw"}')).toBe(
            '{"path":"~\\\\song.sdaw"}'
        );
    });

    it('scrubs provider API keys, headers, Bearer/Basic tokens, query keys, JSON-escaped keys, and URL basic auth', () => {
        const openAiKey = ['sk', 'proj', 'ExampleSecretValue123456'].join('-');
        const googleKey = ['AIza', 'SyExampleFakeKeyValue123456789'].join('');
        const groqKey = ['gsk', 'ExampleSecretValue123456'].join('_');
        const xaiKey = ['xai', 'ExampleSecretValue123456'].join('-');
        const hfKey = ['hf', 'ExampleSecretValue123456'].join('_');
        const ghClassic = ['ghp', 'ExampleToken1234567890'].join('_');
        const ghFine = ['github', 'pat', 'ExampleToken12345678901234'].join('_');
        const bearerSecret = ['example', 'bearer', 'token', '987654'].join('_');
        const basicToken = ['dXNlcjpw', 'YXNzd29yZA=='].join('');
        const querySecret = ['query', 'secret', '999'].join('_');
        const jsonApiKeySecret = ['json', 'secret', '888'].join('_');
        const authUrl = ['https://', 'user', 'name', ':', 'pass', 'word', '@example.com/hook'].join('');
        const apiKeyParam = ['api', 'key=secret_val_123'].join('_');
        const passwordParam = ['pass', 'word: "my-secret"'].join('');
        const jsonAuth = JSON.stringify({ Authorization: `Basic ${basicToken}` });
        const escapedJsonKey = `{\\"apiKey\\":\\"${jsonApiKeySecret}\\"}`;

        const raw = [
            `openai=${openAiKey}`,
            `google=${googleKey}`,
            `groq=${groqKey}`,
            `xai=${xaiKey}`,
            `hf=${hfKey}`,
            `gh=${ghClassic}`,
            `gh2=${ghFine}`,
            `Authorization: Bearer ${bearerSecret}`,
            `x-api-key: ${openAiKey}`,
            `hdr=Bearer ${bearerSecret}`,
            `basicHdr=Basic ${basicToken}`,
            `url=${authUrl}`,
            `q=https://api.example.com/v1?key=${querySecret}&mode=1`,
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
            'secret_val_123',
            'my-secret',
            'username:password',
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
