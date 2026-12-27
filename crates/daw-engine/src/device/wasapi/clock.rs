//! Off-deadline observations of one WASAPI stream's presentation clock.

use crate::capture_clock::{device_presentation_end, PresentationTime};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use triple_buffer::{Input, Output};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct StreamContext {
    pub epoch: u64,
    pub exclusive: bool,
    pub sample_rate: u32,
    pub buffer_frames: u32,
}

/// A position whose GetPosition status was exactly S_OK. The caller must
/// withhold all other statuses, including S_FALSE, rather than promote them.
#[derive(Clone, Copy, Debug)]
pub(super) struct ClockPosition {
    pub position: u64,
    pub frequency: u64,
}

#[derive(Clone, Copy)]
struct Observation {
    context: StreamContext,
    position: ClockPosition,
    before: Instant,
    after: Instant,
    submitted_before: u64,
    submitted_after: u64,
}

pub(super) struct ClockProducer {
    context: StreamContext,
    submitted: Arc<AtomicU64>,
    output: Input<Option<Observation>>,
}

pub(super) struct ClockConsumer {
    submitted: Arc<AtomicU64>,
    input: Output<Option<Observation>>,
    last: Option<Observation>,
}

/// A fresh channel and counter are required for each opened stream. The
/// counter starts at zero and includes successful silent prefill releases.
pub(super) fn clock_pair(
    context: StreamContext,
    submitted: Arc<AtomicU64>,
) -> (ClockProducer, ClockConsumer) {
    let (output, input) = triple_buffer::triple_buffer(&None);
    (
        ClockProducer {
            context,
            submitted: Arc::clone(&submitted),
            output,
        },
        ClockConsumer {
            submitted,
            input,
            last: None,
        },
    )
}

impl ClockProducer {
    /// Called only off the render deadline. A failed or degraded query
    /// publishes absence, so an earlier good result cannot remain trusted.
    pub(super) fn sample(&mut self, query: impl FnOnce() -> Option<ClockPosition>) {
        let submitted_before = self.submitted.load(Ordering::Acquire);
        let before = Instant::now();
        let position = query();
        let after = Instant::now();
        let submitted_after = self.submitted.load(Ordering::Acquire);
        self.output.write(position.map(|position| Observation {
            context: self.context,
            position,
            before,
            after,
            submitted_before,
            submitted_after,
        }));
    }
}

impl ClockConsumer {
    /// Returns a date only while the observation is compatible with the
    /// stream and its committed-frame window. `frames` is the new block;
    /// it is not committed to the counter until ReleaseBuffer succeeds.
    pub(super) fn presentation_end(
        &mut self,
        context: StreamContext,
        frames: u32,
        now: Instant,
    ) -> Option<PresentationTime> {
        let observation = (*self.input.read())?;
        let submitted = self.submitted.load(Ordering::Acquire);
        let window =
            u64::from(context.buffer_frames).checked_mul(if context.exclusive { 2 } else { 1 })?;
        if context != observation.context
            || context.sample_rate == 0
            || window == 0
            || frames == 0
            || frames > context.buffer_frames
            || observation.position.frequency == 0
            || observation.submitted_after < observation.submitted_before
            || observation.submitted_after - observation.submitted_before > window
            || submitted < observation.submitted_after
            || submitted - observation.submitted_after > window
        {
            return None;
        }
        let max_age = Duration::from_secs_f64(window as f64 / f64::from(context.sample_rate));
        if observation
            .after
            .checked_duration_since(observation.before)?
            > max_age
            || now.checked_duration_since(observation.after)? > max_age
        {
            return None;
        }

        // GetFrequency defines the position units in either mode. Compare in
        // integer cross-products, without assuming that units are frames.
        let scaled_position =
            u128::from(observation.position.position) * u128::from(context.sample_rate);
        let frequency = u128::from(observation.position.frequency);
        let lower = observation.submitted_before.saturating_sub(window);
        let upper = observation.submitted_after;
        if scaled_position < u128::from(lower) * frequency
            || scaled_position > u128::from(upper) * frequency
        {
            return None;
        }
        if let Some(last) = self.last {
            if observation.before < last.before
                || observation.position.frequency != last.position.frequency
                || observation.position.position < last.position.position
            {
                return None;
            }
        }
        let end = submitted.checked_add(u64::from(frames))?;
        let presentation = device_presentation_end(
            observation.before,
            observation.after,
            observation.position.position,
            observation.position.frequency,
            end,
            f64::from(context.sample_rate),
            context.epoch,
            false,
        )?;
        if presentation.at <= now {
            return None;
        }
        self.last = Some(observation);
        Some(presentation)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn context(exclusive: bool) -> StreamContext {
        StreamContext {
            epoch: 7,
            exclusive,
            sample_rate: 48_000,
            buffer_frames: 480,
        }
    }

    fn publish(producer: &mut ClockProducer, observation: Observation) {
        producer.output.write(Some(observation));
    }

    fn observation(context: StreamContext, at: Instant) -> Observation {
        Observation {
            context,
            // 10 MHz clock units, not audio frames: 5 ms has elapsed.
            position: ClockPosition {
                position: 50_000,
                frequency: 10_000_000,
            },
            before: at,
            after: at,
            submitted_before: 480,
            submitted_after: 480,
        }
    }

    #[test]
    fn stable_dates_use_clock_frequency_and_include_prefill_in_both_modes() {
        for exclusive in [false, true] {
            let ctx = context(exclusive);
            let committed = Arc::new(AtomicU64::new(480));
            let (mut producer, mut consumer) = clock_pair(ctx, committed);
            let at = Instant::now();
            publish(&mut producer, observation(ctx, at));
            let date = consumer.presentation_end(ctx, 480, at).unwrap();
            assert_eq!(date.at, at + Duration::from_millis(15));
            assert_eq!(date.stream_epoch, 7);
        }
    }

    #[test]
    fn absent_quality_and_incompatible_or_stale_observations_are_withheld() {
        let ctx = context(false);
        let committed = Arc::new(AtomicU64::new(480));
        let (mut producer, mut consumer) = clock_pair(ctx, Arc::clone(&committed));
        let at = Instant::now();
        producer.sample(|| None);
        assert!(consumer
            .presentation_end(ctx, 480, Instant::now())
            .is_none());
        publish(&mut producer, observation(ctx, at));
        assert!(consumer.presentation_end(ctx, 480, at).is_some());
        producer.sample(|| None);
        assert!(consumer
            .presentation_end(ctx, 480, Instant::now())
            .is_none());
        publish(&mut producer, observation(ctx, at));
        let mut reopened = ctx;
        reopened.epoch += 1;
        assert!(consumer.presentation_end(reopened, 480, at).is_none());
        let mut other_mode = ctx;
        other_mode.exclusive = true;
        assert!(consumer.presentation_end(other_mode, 480, at).is_none());
        assert!(consumer
            .presentation_end(ctx, 480, at + Duration::from_millis(11))
            .is_none());
        committed.store(1_441, Ordering::Release);
        assert!(consumer.presentation_end(ctx, 480, at).is_none());
    }

    #[test]
    fn position_ahead_of_released_frames_is_withheld_even_before_the_new_end() {
        let ctx = context(false);
        let committed = Arc::new(AtomicU64::new(480));
        let (mut producer, mut consumer) = clock_pair(ctx, committed);
        let at = Instant::now();
        let mut sample = observation(ctx, at);
        sample.position = ClockPosition {
            position: 600,
            frequency: 48_000,
        };
        publish(&mut producer, sample);
        assert!(consumer.presentation_end(ctx, 480, at).is_none());
        publish(&mut producer, observation(ctx, at));
        assert!(consumer.presentation_end(ctx, 481, at).is_none());
        assert!(consumer.presentation_end(ctx, 480, at).is_some());
    }

    #[test]
    fn late_query_bad_frequency_and_regression_are_withheld() {
        let ctx = context(false);
        let committed = Arc::new(AtomicU64::new(480));
        let (mut producer, mut consumer) = clock_pair(ctx, committed);
        let at = Instant::now();
        let mut sample = observation(ctx, at);
        sample.after += Duration::from_millis(11);
        publish(&mut producer, sample);
        assert!(consumer.presentation_end(ctx, 480, sample.after).is_none());
        sample = observation(ctx, at);
        sample.position.frequency = 0;
        publish(&mut producer, sample);
        assert!(consumer.presentation_end(ctx, 480, at).is_none());
        sample = observation(ctx, at);
        publish(&mut producer, sample);
        assert!(consumer.presentation_end(ctx, 480, at).is_some());
        sample.before += Duration::from_millis(1);
        sample.after = sample.before;
        sample.position.position -= 1;
        publish(&mut producer, sample);
        assert!(consumer.presentation_end(ctx, 480, sample.after).is_none());
    }
}
