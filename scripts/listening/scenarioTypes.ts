/**
 * Listening scenario format, schema `sourdaw.listening-scenario/v1`.
 *
 * Additive growth keeps the same schema version: new step kinds (UI actions
 * during playback, save and reopen), new capture kinds (recordLoopback), new
 * fixture kinds and per-capture engine settings extend the unions below. A
 * change that alters or removes the meaning of an existing field bumps the
 * schema string instead.
 */

export const SCENARIO_SCHEMA = 'sourdaw.listening-scenario/v1';

export const THRESHOLD_METRICS = [
    'integratedLufs',
    'truePeakDbtp',
    'samplePeakDbfs',
    'shortTermMaxLufs',
    'dcOffsetDbfs',
    'noiseFloorDbfs',
    'tailSeconds',
    'stereo.correlation',
    'stereo.minWindowCorrelation',
    'onsets.count',
    'silenceGaps.count',
    // Gaps count only inside the program, so a capture that stops and stays silent needs these bounds.
    'silenceGaps.leadingSilenceSeconds',
    'silenceGaps.trailingSilenceSeconds',
    'clicks.count',
    'discontinuities.count',
    'clipping.count',
    'durationSeconds',
] as const;
export type ThresholdMetric = (typeof THRESHOLD_METRICS)[number];

export const ABSENT_EVENTS = ['clicks', 'discontinuities', 'silenceGaps', 'clipping', 'nonFinite'] as const;
export type AbsentEvent = (typeof ABSENT_EVENTS)[number];

/** Instant events with a level, which a `report` expectation lists. */
export const REPORT_EVENTS = ['clicks', 'discontinuities'] as const;
export type ReportEvent = (typeof REPORT_EVENTS)[number];

/** The measures a `change` or `step` expectation can follow. */
export const AUTOMATION_METRICS = ['levelDb', 'centroidOctaves'] as const;
export type AutomationMetric = (typeof AUTOMATION_METRICS)[number];

export type ScenarioFixture = { kind: 'template'; template: string };

// Optional fields admit `undefined` so parsers can pass an absent value straight through.
export type ScenarioEngine = { sampleRate?: number | undefined; bufferFrames?: number | undefined };

export type CaptureSpec =
    { kind: 'export'; range: 'song' | 'loop' } | { kind: 'loopback'; seconds: number; fromBar?: number | undefined };

export type ScenarioStep =
    | { kind: 'setLoop'; startBar: number; endBar: number }
    | { kind: 'loopOff' }
    | { kind: 'seek'; bar: number }
    | { kind: 'play' }
    | { kind: 'stop' }
    | { kind: 'wait'; seconds: number }
    | { kind: 'capture'; id: string; capture: CaptureSpec };

/**
 * The seam `index` of a loop (1 is the first wrap) sits `index * periodBeats * 60 / bpm` seconds
 * after Play; the window spans `halfWidthSeconds` either side of it.
 */
export type SeamWindow = { periodBeats: number; bpm: number; index: number; halfWidthSeconds: number };

/** `[from, to]` in project beats. */
export type BeatRange = readonly [number, number];

/** Project beats; the fixture's tempo places them. */
export type BeatSpan = { from: number; to: number };

type ExpectationBase = { id: string; capture: string };

/** A report looks at a loop seam or at a span of project beats, never both. */
type ReportWindow =
    | {
          aroundSeam: SeamWindow;
          withinBeats?: undefined;
          /** An export capture that starts at the loop start, searched for hits at the same approximate position. */
          reference?: string | undefined;
      }
    | { withinBeats: BeatSpan; aroundSeam?: undefined; reference?: undefined };

type AutomationBase = ExpectationBase & {
    metric: AutomationMetric;
    /** In dB or octaves, signed: later minus earlier. */
    expected: number;
    tolerance: number;
};

export type ScenarioExpectation =
    | (ExpectationBase & {
          kind: 'threshold';
          metric: ThresholdMetric;
          min?: number | undefined;
          max?: number | undefined;
      })
    | (ExpectationBase & {
          kind: 'absent';
          event: AbsentEvent;
          /** Capture seconds. Mutually exclusive with `aroundSeam`. */
          withinSeconds?: [number, number] | undefined;
          /** The window around a loop seam, timed from the moment the runner pressed Play. */
          aroundSeam?: SeamWindow | undefined;
      })
    | (ExpectationBase &
          ReportWindow & {
              /**
               * Lists the events in a window without deciding pass or fail. Demo fixtures are dense
               * and differ between passes, and the discontinuity detector has no measured margin on
               * such material, so their discontinuities are reported for a person to cross-check.
               */
              kind: 'report';
              event: ReportEvent;
          })
    // On a rhythm, each `change` window must hold whole repeats of the pattern.
    | (AutomationBase & { kind: 'change'; before: BeatRange; after: BeatRange })
    // `step` takes level only and is for steady material: it refuses when the level varies around its two
    // levels by more than 0.15 of the expected step. That refused the late, wrong-sized and ramped steps swept
    // on rhythms, but does not prove a signal steady. It also refused some true steps on lowpassed noise and
    // on a 40 Hz tone.
    // Still passing, with 6 dB steps and windowBeats 2 on a 440 Hz tone and wideband noise, at maxOffsetMs
    // 30 / 200 (spans are shares of the region, 2 * windowBeats):
    // - at tolerance 1, linear ramps up to 0.2 / 0.34 and S-shaped ones up to 0.28 / 0.47;
    // - at tolerance 0.5 to 1.5, a jump short by up to 0.9-2.9 / 1.3-3.1 dB with drift making up the rest;
    // - at tolerance 1, two, three or four equal steps within 0.03, 0.14, 0.1 / 0.11, 0.24, 0.24.
    // Use `change` on demos and rhythms.
    // For `change` and `step` alike, an offset that switches on or drifts inside a window counts as sound.
    | (AutomationBase & {
          kind: 'step';
          metric: 'levelDb';
          atBeat: number;
          windowBeats: number;
          maxOffsetMs: number;
      })
    | (ExpectationBase & {
          kind: 'null';
          reference: string;
          maxResidualDb: number;
          gainMatched?: boolean | undefined;
          alignMaxMs?: number | undefined;
          /**
           * An exact repeat: the captures must align at lag 0 and samples outside the overlap
           * (a truncated or padded render) count as residual energy. Excludes `gainMatched`.
           */
          strict?: boolean | undefined;
      })
    | (ExpectationBase & {
          kind: 'periodic';
          periodBeats: number;
          bpm: number;
          maxResidualDb: number;
          skipSeconds?: number | undefined;
      });

export type Scenario = {
    schema: typeof SCENARIO_SCHEMA;
    id: string;
    description: string;
    fixture: ScenarioFixture;
    engine?: ScenarioEngine | undefined;
    steps: ScenarioStep[];
    expectations: ScenarioExpectation[];
};

export type ParseScenarioResult = { ok: true; scenario: Scenario } | { ok: false; errors: string[] };
