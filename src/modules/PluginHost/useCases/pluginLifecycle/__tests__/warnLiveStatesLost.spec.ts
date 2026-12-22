import { beforeEach, describe, expect, it, vi } from 'vitest';

import { warnLiveStatesLost } from '../warnLiveStatesLost';

const mocks = vi.hoisted(() => ({ notifyUser: vi.fn<(message: string, level?: string) => void>() }));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));

const ONE = 'could not be read before unloading — the plugin comes back without them.';
const SEVERAL = 'could not be read before unloading — the plugins come back without them.';

describe('warnLiveStatesLost', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('says nothing when nothing was lost', () => {
        warnLiveStatesLost(new Set());

        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it.each<[(string | undefined)[], string]>([
        [['Poly Synth'], `Unsaved edits in Poly Synth ${ONE}`],
        [['Poly Synth', 'Hall Reverb'], `Unsaved edits in Poly Synth, Hall Reverb ${SEVERAL}`],
        [[undefined], `Unsaved edits in a plugin ${ONE}`],
        [[undefined, 'Poly Synth'], `Unsaved edits in Poly Synth, another plugin ${SEVERAL}`],
    ])('words the notice for %j', (names, notice) => {
        warnLiveStatesLost(new Set(names));

        expect(mocks.notifyUser).toHaveBeenCalledExactlyOnceWith(notice, 'warning');
    });
});
