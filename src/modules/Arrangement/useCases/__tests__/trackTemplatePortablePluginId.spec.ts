import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TrackDummy } from '../../__tests__/TrackDummy';
import { setDeviceTemplateStateAdapters } from '../../ports/deviceTemplateStateAdapters';
import { getTrackById } from '../../repositories/track/getTrackById';
import { getTrackState } from '../../repositories/track/getTrackState';
import { setTrackState } from '../../repositories/track/setTrackState';
import { loadTrackTemplate } from '../loadTrackTemplate';
import { saveTrackAsTemplate } from '../saveTrackAsTemplate';
import { trackTemplateCache } from '../trackTemplate';

vi.mock('../../repositories/track/getTrackById', () => ({ getTrackById: vi.fn() }));
vi.mock('../../repositories/track/getTrackState', () => ({ getTrackState: vi.fn() }));
vi.mock('../../repositories/track/setTrackState', () => ({ setTrackState: vi.fn() }));

describe('a track template of a hosted plugin', () => {
    beforeEach(() => {
        setDeviceTemplateStateAdapters({});
        vi.clearAllMocks();
        localStorage.clear();
        trackTemplateCache.templates = null;
    });

    it('keeps the portable id through save and load from storage', () => {
        vi.mocked(getTrackById).mockReturnValue(
            TrackDummy.create({
                id: 'source',
                devices: [
                    {
                        id: 'device-1',
                        name: 'Reverb',
                        type: 'external-plugin',
                        bypassed: false,
                        parameterValues: {},
                        externalPluginId: 'path-hash-1',
                        externalInstanceId: 'instance-1',
                        externalPluginPortableId: 'clap:com.vendor.reverb',
                    },
                ],
            })
        );
        vi.mocked(getTrackState).mockReturnValue({ tracks: [], selectedTrackId: null, ghostClips: [] });
        const template = saveTrackAsTemplate('source', 'Verb')!;
        // Read it back from storage, not from the cache the save filled.
        trackTemplateCache.templates = null;

        loadTrackTemplate(template.id);

        const [applied] = vi.mocked(setTrackState).mock.calls[0]![0].tracks;
        expect(applied?.devices[0]?.externalPluginPortableId).toBe('clap:com.vendor.reverb');
    });
});
