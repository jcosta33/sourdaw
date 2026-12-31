import { describe, expect, it } from 'vitest';

import { buildReadonlyAnswerSystemPrompt } from '../buildReadonlyAnswerSystemPrompt';

describe('buildReadonlyAnswerSystemPrompt', () => {
    it('words the stereo mix export with the labels it is given', () => {
        const prompt = buildReadonlyAnswerSystemPrompt({
            commandPalette: { title: 'Palette', exportAudio: 'Export' },
            audioExport: {
                mixdown: 'Mix',
                mixdownDetail: '(all)',
                outputChannels: 'Channels',
                stereo: 'Two',
                wav: 'Wave',
            },
        });

        expect(prompt).toContain(
            '\nIn the desktop app, open Palette and choose Export. For a stereo project mix, select Mix (all), set Channels to Two, and choose Wave.\n'
        );
    });
});
