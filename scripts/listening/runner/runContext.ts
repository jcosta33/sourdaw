import type { Scenario } from '../scenarioTypes';
import type { OutputWatch } from './outputGuard';
import type { RunProgress, RunRecord } from './runRecord';
import type { CalibrationRecord } from './transportDriver';
import type { ElectronApplication, Page } from 'playwright';

export type RunState = {
    calibration: CalibrationRecord | null;
    /** Armed before launch; only `runLive` disarms it, after the app tree is confirmed stopped. */
    watch: OutputWatch;
    /** The loop the runner set on the ruler, in beats, once verified. */
    loopBeats: { startBeat: number; endBeat: number } | null;
};

export type RunContext = {
    lane: string;
    runDir: string;
    scenario: Scenario;
    page: Page;
    app: ElectronApplication;
    record: RunRecord;
    /** Prints step boundaries and notes, and rewrites the run record at each boundary. */
    progress: RunProgress;
    state: RunState;
};
