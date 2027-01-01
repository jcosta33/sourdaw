import { describe, expect, it } from 'vitest';

import { buildReadonlyAnswerSystemPrompt } from '../buildReadonlyAnswerSystemPrompt';

describe('buildReadonlyAnswerSystemPrompt', () => {
    it('words the stereo mix export and clip gain guidance with the labels it is given', () => {
        const prompt = buildReadonlyAnswerSystemPrompt({
            commandPalette: { title: 'Palette', exportAudio: 'Export' },
            audioExport: {
                mixdown: 'Mix',
                outputChannels: 'Channels',
                stereo: 'Two',
                wav: 'Wave',
            },
            clipGain: { section: 'Level', control: 'Clip Level' },
        });

        expect(prompt).toContain(
            '\nIn the desktop app, open Palette and choose Export. For a stereo project mix, select Mix, set Channels to Two, and choose Wave.\n'
        );
        expect(prompt).toContain(
            '\nSelect a clip and open its Inspector. In Level, use Clip Level to adjust the selected clip independently of the track fader.\n'
        );
    });
});
