import { createRoot } from 'react-dom/client';

import '#/styles/main.css';

import { type SampleMeta } from '../../../models/CrumbsTypes';
import { crumbsStore, defaultCrumbsState } from '../../../stores/crumbsStore';
import { CrumbsPanel } from '../CrumbsPanel';

const deviceId = 'compact-probe';
const empty = new URLSearchParams(window.location.search).has('empty');
const fileName = `${'W'.repeat(96)}.wav`;
const loadedSample: SampleMeta = {
    sampleId: 1,
    sampleRate: 48000,
    channels: 1,
    frameCount: 48000,
    durationSecs: 1,
    detectedRoot: null,
    detectedBpm: null,
    category: 'percussive',
    filePath: `/samples/${fileName}`,
    fileName,
};

crumbsStore.set({
    [deviceId]: {
        ...defaultCrumbsState,
        activeSample: empty ? null : loadedSample,
        // With no peaks the screen says the waveform cannot be shown, and the status has no word to scroll to.
        waveformPeaks: empty ? [] : [-0.5, 0.5, -0.25, 0.25],
    },
});

const root = document.getElementById('root');
if (!root) {
    throw new Error('Crumbs compact probe root is missing');
}
createRoot(root).render(
    <div style={{ width: '100vw', maxWidth: 1200, height: '100vh' }}>
        <CrumbsPanel deviceId={deviceId} />
    </div>
);
