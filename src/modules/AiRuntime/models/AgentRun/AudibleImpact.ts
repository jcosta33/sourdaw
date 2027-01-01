import { MAX_METRIC_GOAL_STATE_BYTES, type MetricGoal, type MetricGoalEvaluation } from '../MetricGoalAdmission';

/** A scalar figure exactly as the measurement reported it, with the unit its metric definition fixes. */
export type AgentRunMeasuredFigure = { value: number; unit: string };

/** One metric a measured preview moved: its figures before and after the batch and the compared change. */
export type AgentRunMeasuredAudibleMetric = {
    targetId: string;
    targetKind: 'master' | 'track' | 'bus';
    /** The beat range the figures were measured over. */
    range: { startBeat: number; endBeat: number; sectionId: string | null };
    metricId: string;
    baseline: AgentRunMeasuredFigure;
    preview: AgentRunMeasuredFigure;
    delta: AgentRunMeasuredFigure;
};

/** The most figures a plan's audible claim lists; the persisted run is refused past it, so a claim never exceeds it. */
export const MAX_AUDIBLE_CLAIM_METRICS = 256;

/**
 * The most predictions a plan's audible claim lists. A goal state is at most
 * `MAX_METRIC_GOAL_STATE_BYTES` and the smallest goal serializes to 188 bytes, so no state holds more
 * goals than this and a claim derived from a stored state never exceeds the reader's ceiling.
 */
export const MAX_AUDIBLE_PREDICTIONS = Math.floor(MAX_METRIC_GOAL_STATE_BYTES / 188);

/** What a measured verification found for one prediction: the evaluation's own figures for that goal. */
export type AgentRunAudiblePredictionOutcome = Pick<
    MetricGoalEvaluation['criteria'][number],
    'baseline' | 'observed' | 'reference' | 'unit' | 'status'
>;

/**
 * One frozen metric goal as the plan predicts it before any preview is measured: the goal's own fields,
 * and `outcome` once a measurement bound to the same batch has been evaluated against it.
 */
export type AgentRunAudiblePrediction = Pick<
    MetricGoal<string>,
    | 'goalId'
    | 'stepId'
    | 'metricId'
    | 'band'
    | 'targetIds'
    | 'referenceTargetIds'
    | 'range'
    | 'relation'
    | 'targetValue'
    | 'tolerance'
    | 'source'
> & { outcome: AgentRunAudiblePredictionOutcome | null };

/** The admission's verdict on the predictions against the bound measurement. */
export type AgentRunAudibleVerification = {
    status: 'verified' | 'blocked';
    failure: MetricGoalEvaluation['failure'];
    reason: string | null;
};

/** The metrics a bound measurement moved, never a prediction; omitted when more moved than a plan can list. */
export type AgentRunObservedAudibleImpact =
    | { status: 'listed'; metrics: AgentRunMeasuredAudibleMetric[] }
    | { status: 'omitted'; reason: string };

/**
 * What the plan says the batch does to the sound: nothing, the figures of a measurement bound to
 * exactly this batch at this revision, or the frozen metric goals of a perceptual or comparative
 * request stated as predictions before measurement and shown beside what was measured after it.
 */
export type AgentRunPlanAudibleImpact =
    | { status: 'not-claimed'; reason: string }
    | { status: 'measured'; revision: string; batchContentHash: string; metrics: AgentRunMeasuredAudibleMetric[] }
    | {
          status: 'predicted';
          kind: 'perceptual' | 'comparative';
          revision: string;
          batchContentHash: string;
          predictions: AgentRunAudiblePrediction[];
          /** Null until a measurement bound to this batch exists. */
          verification: AgentRunAudibleVerification | null;
          observed: AgentRunObservedAudibleImpact;
      };
