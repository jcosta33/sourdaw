import { describe, expect, it } from 'vitest';

import { pluginEditorEmbeddingRefusal } from '../pluginEditorEmbedding.js';

describe('pluginEditorEmbeddingRefusal', () => {
    it('allows editors on Linux when the app runs on X11', () => {
        expect(pluginEditorEmbeddingRefusal('linux', 'x11', undefined)).toBeUndefined();
    });

    it.each([
        { platformArgument: 'wayland', named: 'wayland' },
        { platformArgument: 'auto', named: 'auto' },
        { platformArgument: 'x11', named: 'wayland' },
        { platformArgument: '', named: 'wayland' },
    ])('tells a user who passed "$platformArgument" to start without that option', ({ platformArgument, named }) => {
        expect(pluginEditorEmbeddingRefusal('linux', 'wayland', { reason: 'user-chose', platformArgument })).toBe(
            `Plugin editors need X11, but Sourdaw was started with --ozone-platform=${named}. Quit Sourdaw and start it again without that option.`
        );
    });

    it('says to check XWayland when no X server could be reached at startup', () => {
        expect(pluginEditorEmbeddingRefusal('linux', 'wayland', { reason: 'no-x-server' })).toBe(
            'Plugin editors need X11, and Sourdaw could not connect to an X server on this computer when it started. Check that XWayland is installed and running, then restart Sourdaw.'
        );
    });

    it.each([
        { ozone: 'wayland', stay: { reason: 'restart-not-possible' } as const },
        { ozone: '', stay: undefined },
    ])('says how to start on X11 by hand under the "$ozone" platform', ({ ozone, stay }) => {
        expect(pluginEditorEmbeddingRefusal('linux', ozone, stay)).toBe(
            'Plugin editors need X11. Quit Sourdaw and start it again with --ozone-platform=x11. On a Wayland desktop this runs Sourdaw through XWayland.'
        );
    });

    it.each(['darwin', 'win32'] as const)('never refuses on %s, which has no Ozone platform', (platform) => {
        expect(pluginEditorEmbeddingRefusal(platform, '', undefined)).toBeUndefined();
    });
});
