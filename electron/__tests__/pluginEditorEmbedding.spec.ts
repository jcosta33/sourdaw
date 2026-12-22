import { describe, expect, it } from 'vitest';

import { pluginEditorEmbeddingRefusal } from '../pluginEditorEmbedding.js';

describe('pluginEditorEmbeddingRefusal', () => {
    it('allows editors on Linux when the app runs on X11', () => {
        expect(pluginEditorEmbeddingRefusal('linux', 'x11')).toBeUndefined();
    });

    it.each(['wayland', ''])('refuses on Linux for the "%s" platform and says how to start on X11', (ozone) => {
        const refusal = pluginEditorEmbeddingRefusal('linux', ozone);

        expect(refusal).toContain('X11');
        expect(refusal).toContain('XWayland');
        expect(refusal).toContain('--ozone-platform=x11');
    });

    it.each(['darwin', 'win32'] as const)('never refuses on %s, which has no Ozone platform', (platform) => {
        expect(pluginEditorEmbeddingRefusal(platform, '')).toBeUndefined();
    });
});
