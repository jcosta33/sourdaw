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

type ExpectationBase = { id: string; capture: string };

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
    | (ExpectationBase & {
          /**
           * Lists the events in a seam window without deciding pass or fail. Demo fixtures are dense
           * and differ between passes, and the discontinuity detector has no measured margin on such
           * material, so their seam discontinuities are reported for a person to cross-check.
           */
          kind: 'report';
          event: ReportEvent;
          aroundSeam: SeamWindow;
          /** An export capture that starts at the loop start, searched for hits at the same approximate position. */
          reference?: string | undefined;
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
