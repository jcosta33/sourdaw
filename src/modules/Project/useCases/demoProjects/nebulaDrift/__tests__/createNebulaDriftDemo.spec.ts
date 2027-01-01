import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, it, expect } from 'vitest';

import { demo5_NebulaDrift } from '../createNebulaDriftDemo';

/**
 * The demo is engine-bound: demo5_NebulaDrift() wires real AudioEngine use-cases
 * (addDeviceToStrip / ensureTrackStrip / waitForDevices) and worklet `?worker&url`
 * modules that need a live AudioContext, so it cannot be invoked end-to-end under
 * jsdom. The regression below therefore guards the one piece of baked data the fix
 * corrects — the Grain Haze freeze state — by reading the demo's production source
 * closure: every non-test module in this demo directory.
 *
 * A frozen freezeState without a cached buffer id — for example,
 * `tGrainHaze.freezeState = { status: 'frozen', frozenBufferId: 'demo-grain-haze-frozen' }`
 * — makes the freeze-aware export and scheduling paths skip the track's clip
 * scheduling and read the absent buffer, so every export of this demo emits a
 * "missing audio buffer" warning and drops Grain Haze to silence. Shipping the
 * track unfrozen makes the export schedule its live clips instead.
 */
const demoDirectory = join(dirname(fileURLToPath(import.meta.url)), '..');
const demoFiles = readdirSync(demoDirectory)
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.spec.ts') && !file.endsWith('.test.ts'))
    .sort();
const demoSource = demoFiles.map((file) => readFileSync(join(demoDirectory, file), 'utf8')).join('\n');

describe('createNebulaDriftDemo', () => {
    it('exports demo5_NebulaDrift', () => {
        expect(typeof demo5_NebulaDrift).toBe('function');
    });

    it('does not reference the phantom frozen buffer id that was never cached', () => {
        expect(demoSource).not.toContain('demo-grain-haze-frozen');
    });

    it('does not bake a frozen freezeState (no producer writes a frozen buffer for the demo)', () => {
        expect(demoSource).not.toMatch(/freezeState\s*=\s*\{[^}]*status:\s*['"]frozen['"]/);
    });

    it('does not truncate demo device/track ids to 8 hex chars (collision risk at scale)', () => {
        expect(demoSource).not.toContain('randomUUID().slice(0, 8)');
    });

    it('marks its newly constructed Dutch Oven with the corrected damping semantics', () => {
        const dutchOven = demoSource.match(/type:\s*['"]dutch-oven['"][\s\S]*?parameterValues:\s*\{([\s\S]*?)\n\s*\}/);
        expect(dutchOven?.[1]).toContain('fdn_damping_version: 2');
    });

    it('checks every constructed device against release admission', () => {
        expect(demoSource).toContain('assertReleaseAdmittedDevices(tracks);');
    });

    it('builds the demo transport on the preference-seeded state, not the unseeded model default', () => {
        // The demo's full-state transport replace runs after the store reset has
        // seeded the Recording preferences; rebuilding from the model default
        // would silently drop that seed. Transport's new-project seed builds on
        // the preferences.
        expect(demoSource).toContain('seedTransportForNewProject({ tempo: bpm');
    });

    /**
     * Intro audibility.
     *
     * The staggered gain staircase is the composition and is deliberately
     * untouched. What these guard is that it starts from an audible floor. Both
     * read the numeric literal rather than the surrounding text, so they fail on
     * a value change and not on a reformat.
     *
     * This file asserts against source because `demo5_NebulaDrift()` wires real
     * AudioEngine use-cases and worklet modules that need a live AudioContext, so
     * it cannot run under jsdom; a signal-level assertion belongs elsewhere.
     */
    const AUDIBLE_GAIN_FLOOR = 0.15;

    it('opens on an audible Levain bed rather than a −20 dB whisper', () => {
        const match = demoSource.match(/const levBed = ([\d.]+);/);
        expect(match).not.toBeNull();

        const levBed = Number(match![1]);
        expect(levBed).toBeGreaterThanOrEqual(AUDIBLE_GAIN_FLOOR);
    });

    it('has Dark Mist already sounding at beat 0, since it carries the intro alone', () => {
        const laneStart = demoSource.indexOf("'Mist level'");
        expect(laneStart).toBeGreaterThan(0);

        const firstPoint = demoSource.slice(laneStart).match(/\{ beat: 0, value: ([\d.]+),/);
        expect(firstPoint).not.toBeNull();
        expect(Number(firstPoint![1])).toBeGreaterThan(0);
    });

    it('commits project truth before starting the detached device-readiness report', () => {
        const metadataCreationOffset = demoSource.lastIndexOf('createFreshProjectMetadata({');
        const projectWriteOffset = demoSource.lastIndexOf('projectStore.set(projectMetadata);');
        const readinessOffset = demoSource.indexOf(
            'reportDeviceReadinessWhenSettled(waitForDevices(), committedGeneration);'
        );

        expect(metadataCreationOffset).toBeGreaterThan(0);
        expect(projectWriteOffset).toBeGreaterThan(0);
        expect(readinessOffset).toBeGreaterThan(0);
        expect(metadataCreationOffset).toBeLessThan(projectWriteOffset);
        expect(projectWriteOffset).toBeLessThan(readinessOffset);
        // The demo's app action must settle before bank admission does, or the
        // launch overlay waits for the Levain bank to finish staging.
        expect(demoSource).not.toContain('await waitForDevices()');
    });

    it("states Auto Makeup on in the master 'Ceiling' limiter", () => {
        const ceiling = demoSource.match(/addDev\(masterTrack,\s*'builtin-limiter',\s*'Ceiling',\s*\{([^}]*)\}\)/);
        expect(ceiling?.[1]).toMatch(/'lim-auto-makeup':\s*1\b/);
    });
});
