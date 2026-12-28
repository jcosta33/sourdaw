use std::f32::consts::PI;

use super::{
    validate_process_request, BypassPolicy, ChannelSupport, Discontinuity, DrainRequest,
    DrainStatus, PlaybackRateRatio, PreparationRequest, PreparedTimeStretch, ProcessReport,
    ProcessRequest, ProcessingClass, StreamingTimeStretchProcessor, TimeStretchCapabilities,
    TimeStretchError, TimeStretchPreparer, TimeStretchTiming,
};

const FRAME: usize = 1024;
const HOP: usize = FRAME / 2;
const SEARCH_RADIUS: u64 = 256;
const LOOKAHEAD: usize = FRAME + 2 * SEARCH_RADIUS as usize;
const CLAIM_FRAMES: usize = 4 * HOP;
const QUIET_FRAMES: usize = 64;
const QUIET_AMPLITUDE: f32 = 0.0001;
// A 30 dB rise above the input quiet floor detects an abrupt edge without using
// the independent output acceptance detector's level or timing thresholds.
const HARD_ONSET_AMPLITUDE: f32 = QUIET_AMPLITUDE * 32.0;
// Rises are at least QUIET_FRAMES + 1 apart. With the source-rate cursor a live
// claim has either been admitted within LOOKAHEAD ahead of the source clock or
// has not yet reached CLAIM_FRAMES behind it, which bounds live claims by
// (LOOKAHEAD + CLAIM_FRAMES) / (QUIET_FRAMES + 1) + 2. Keep the older, wider
// bound as headroom so the capacity reserved at prepare can never be exceeded
// by a rise admitted under the spacing rule.
const CLAIM_SLOTS: usize = (LOOKAHEAD + 2 * CLAIM_FRAMES) / (QUIET_FRAMES + 1) + 2;
// The admission head leads the nominal source clock by at most LOOKAHEAD and
// correlation can reach 2 * SEARCH_RADIUS behind it. A claim cursor starts at
// the clock crossing and advances by the same effective rate as the source
// clock, so its read tracks the clock instead of trailing it by a claim length;
// HISTORY_FRAMES retains one CLAIM_FRAMES window as safety margin for that and
// for the rounded fractional read.
const HISTORY_FRAMES: usize = LOOKAHEAD + 2 * SEARCH_RADIUS as usize + CLAIM_FRAMES;
const MAX_BLOCK_FRAMES: usize = 2048;

type Frame = [f32; 2];

// `remaining` is measured in source frames, so the fade geometry is independent
// of the playback rate.
fn claim_weight(remaining: f64) -> f32 {
    if remaining > HOP as f64 {
        1.0
    } else {
        (remaining.max(0.0) / HOP as f64) as f32
    }
}

// The claim cursor is fractional in source frames. Reads select the nearest
// source frame instead of flooring or interpolating: at rates below one a
// floor or interpolated read repeats or smears a one-frame onset into the next
// output frame, while a nearest read keeps the onset at the clock-crossing
// frame and selects one defined source frame per output. The claim is a
// direct-source overlay, so its aliasing is the accepted cost of that scope.
// The read is clamped to the last frame before `end`, so a rounded cursor
// cannot select a frame outside the claim window.
fn claim_read_index(position: f64, end: u64) -> u64 {
    ((position + 0.5).floor() as u64).min(end.saturating_sub(1))
}

/// Prepares a dormant WSOLA stream with caller-owned planar buffers.
pub struct WsolaPreparer;

impl TimeStretchPreparer for WsolaPreparer {
    type Processor = WsolaProcessor;

    fn prepare(
        &mut self,
        request: PreparationRequest,
    ) -> Result<Self::Processor, TimeStretchError> {
        let prepared = PreparedTimeStretch::prepare(
            TimeStretchCapabilities {
                min_sample_rate_hz: 8_000,
                max_sample_rate_hz: 192_000,
                min_input_frames: 1,
                max_input_frames: MAX_BLOCK_FRAMES,
                min_output_frames: 1,
                max_output_frames: MAX_BLOCK_FRAMES,
                channel_support: ChannelSupport::MonoAndStereo,
                min_playback_rate_ratio: PlaybackRateRatio::new(0.5)
                    .map_err(|_| TimeStretchError::InvalidCapabilities)?,
                max_playback_rate_ratio: PlaybackRateRatio::new(2.0)
                    .map_err(|_| TimeStretchError::InvalidCapabilities)?,
                processing_class: ProcessingClass::RealtimeStreaming,
                bypass_policy: BypassPolicy::Unsupported,
            },
            request,
            TimeStretchTiming {
                latency_frames: FRAME,
                // At the minimum rate, each retained source frame can authorize two output frames.
                tail_frames: 2 * LOOKAHEAD,
            },
        )?;

        Ok(WsolaProcessor {
            prepared,
            window: std::array::from_fn(|frame| {
                0.5 * (1.0 - (2.0 * PI * frame as f32 / FRAME as f32).cos())
            }),
            source: SourceHistory {
                frames: Box::new([[0.0; 2]; HISTORY_FRAMES]),
                end: 0,
                weights: Box::new([0.0; HISTORY_FRAMES]),
                quiet: QUIET_FRAMES,
                claim_end: 0,
                claims: Vec::with_capacity(CLAIM_SLOTS),
            },
            overlap: [[0.0; 2]; HOP],
            search_overlap: [[0.0; 2]; HOP],
            pending: [[0.0; 2]; HOP],
            pending_offset: HOP,
            clock: SourceClock::new(prepared.initial_playback_rate_ratio()),
            previous_offset: 0,
            started: false,
            draining: false,
        })
    }
}

#[derive(Clone, Copy)]
struct Claim {
    onset: u64,
    cursor: Option<f64>,
    end: u64,
}

// Claim invariant and limitation: a claim is a time-scaled direct-source
// transient overlay, not a WSOLA grain. Its fractional source cursor starts at
// zero on the first emitted frame whose source clock reaches the onset and
// advances by that frame's effective rate, including a ratio-change frame.
// The main path is attenuated at source position p by
// claim_weight(CLAIM_FRAMES - (p - onset)); the argument is in source frames,
// not output frames. Both therefore consume the <= CLAIM_FRAMES source window
// over CLAIM_FRAMES / rate output frames, apart from the sub-frame
// clock-crossing offset and the WSOLA grain latency around the window edges.
// A claim truncated at EOF holds the last available source frame while its
// weights and geometry continue, rather than reading zeros past the input end.
// This overlay does not preserve pitch inside the claimed window; outside
// claims WSOLA retains its pitch-preserving behaviour.

struct SourceHistory {
    frames: Box<[Frame; HISTORY_FRAMES]>,
    weights: Box<[f32; HISTORY_FRAMES]>,
    end: u64,
    quiet: usize,
    claim_end: u64,
    claims: Vec<Claim>,
}

impl SourceHistory {
    fn append(&mut self, input: &[&[f32]], start: usize, count: usize) {
        for offset in start..start + count {
            let index = (self.end % HISTORY_FRAMES as u64) as usize;
            for (slot, channel) in self.frames[index].iter_mut().zip(input) {
                *slot = channel[offset];
            }
            let amplitude = self.frames[index]
                .iter()
                .map(|sample| sample.abs())
                .fold(0.0_f32, f32::max);
            if self.quiet >= QUIET_FRAMES
                && amplitude >= HARD_ONSET_AMPLITUDE
                && self.claims.len() < CLAIM_SLOTS
            {
                // The preceding source interval ends in quiet; stop its replay before
                // admitting the next onset so it retains its own source-position deadline.
                for claim in self.claims.iter_mut() {
                    if claim.end > self.end {
                        claim.end = self.end;
                    }
                }
                self.claim_end = self.end + CLAIM_FRAMES as u64;
                self.claims.push(Claim {
                    onset: self.end,
                    cursor: None,
                    end: self.claim_end,
                });
            }
            self.quiet = if amplitude <= QUIET_AMPLITUDE {
                self.quiet.saturating_add(1)
            } else {
                0
            };
            let remaining = self.claim_end.saturating_sub(self.end) as f64;
            self.weights[index] = claim_weight(remaining);
            self.end += 1;
        }
    }

    fn grain_frame(&self, position: u64) -> Frame {
        let frame = self.frame(position);
        if position >= self.end {
            return frame;
        }
        let weight = self.weights[(position % HISTORY_FRAMES as u64) as usize];
        frame.map(|sample| sample * (1.0 - weight))
    }

    fn frame(&self, position: u64) -> Frame {
        if position >= self.end {
            return [0.0; 2];
        }
        debug_assert!(self.end - position <= HISTORY_FRAMES as u64);
        self.frames[(position % HISTORY_FRAMES as u64) as usize]
    }
}

struct SourceClock {
    anchor: f64,
    output_since_anchor: u64,
    rate: PlaybackRateRatio,
}

impl SourceClock {
    fn new(rate: PlaybackRateRatio) -> Self {
        Self {
            anchor: 0.0,
            output_since_anchor: 0,
            rate,
        }
    }

    fn position_at(&self, output_offset: u64) -> f64 {
        self.anchor + (self.output_since_anchor + output_offset) as f64 * self.rate.get()
    }

    fn end_of_next_frame(&self, rate: PlaybackRateRatio) -> f64 {
        if rate == self.rate {
            return self.position_at(1);
        }
        self.position_at(0) + rate.get()
    }

    fn advance(&mut self, rate: PlaybackRateRatio) {
        // Keep an anchor for each rate segment so analysis hops never round away fractional frames.
        if rate != self.rate {
            self.anchor = self.position_at(0);
            self.output_since_anchor = 0;
            self.rate = rate;
        }
        self.output_since_anchor += 1;
    }
}

/// Prepared WSOLA stream. Source and destination positions are relative to the latest reset.
/// Draining ends input admission until reset. Reported output starts at stream sample zero.
pub struct WsolaProcessor {
    prepared: PreparedTimeStretch,
    window: [f32; FRAME],
    source: SourceHistory,
    overlap: [Frame; HOP],
    search_overlap: [Frame; HOP],
    pending: [Frame; HOP],
    pending_offset: usize,
    clock: SourceClock,
    previous_offset: i64,
    started: bool,
    draining: bool,
}

impl WsolaProcessor {
    fn grain_target(&self, nominal: u64) -> u64 {
        nominal.saturating_add_signed(self.previous_offset)
    }

    fn required_source_end(&self) -> u64 {
        // Main-path admission lookahead. A claim cursor advances at the source
        // clock's effective rate once started, so its rounded source read stays
        // inside this lookahead; process() still pins the selected claim frame
        // on each emission so a claim that starts or ends on this frame is exact.
        if !self.started {
            return FRAME as u64;
        }
        let nominal = self.clock.position_at(0) as u64;
        let target = self.grain_target(nominal);
        nominal.max(target + SEARCH_RADIUS) + FRAME as u64
    }

    fn render_hop(&mut self) {
        let nominal = self.clock.position_at(0) as u64;
        let target = self.grain_target(nominal);
        let source_start = if !self.started {
            Some(0)
        } else if nominal + FRAME as u64 <= self.source.end {
            let best = self.best_start(target);
            self.previous_offset = best as i64 - target as i64;
            Some(best.min(self.source.end - FRAME as u64))
        } else {
            // At EOF, finish the held overlap without starting another full source window.
            None
        };

        for (offset, ((pending, overlap), search_overlap)) in self
            .pending
            .iter_mut()
            .zip(&mut self.overlap)
            .zip(&mut self.search_overlap)
            .enumerate()
        {
            let (head, tail, search_tail) =
                source_start.map_or(([0.0; 2], [0.0; 2], [0.0; 2]), |start| {
                    let position = start + offset as u64;
                    (
                        self.source.grain_frame(position),
                        self.source.grain_frame(position + HOP as u64),
                        self.source.frame(position + HOP as u64),
                    )
                });
            for (channel, (output, held)) in pending.iter_mut().zip(overlap).enumerate() {
                let incoming = head[channel] * self.window[offset];
                *output = (f64::from(*held) + f64::from(incoming))
                    .clamp(-f64::from(f32::MAX), f64::from(f32::MAX))
                    as f32;
                *held = tail[channel] * self.window[offset + HOP];
                search_overlap[channel] = search_tail[channel] * self.window[offset + HOP];
            }
        }
        self.pending_offset = 0;
        self.started = true;
    }

    fn best_start(&self, target: u64) -> u64 {
        let first = target.saturating_sub(SEARCH_RADIUS);
        let last = (target + SEARCH_RADIUS).min(self.source.end - HOP as u64);
        let energy_out: f64 = self
            .search_overlap
            .iter()
            .flat_map(|frame| frame.iter())
            .map(|&sample| {
                let sample = f64::from(sample);
                sample * sample
            })
            .sum();
        if energy_out == 0.0 {
            return target.clamp(first, last);
        }

        let mut best = first;
        let mut best_score = f64::NEG_INFINITY;
        for candidate in first..=last {
            let score = self.correlation(candidate, energy_out);
            if score > best_score
                || (score == best_score && candidate.abs_diff(target) < best.abs_diff(target))
            {
                best = candidate;
                best_score = score;
            }
        }
        best
    }

    fn correlation(&self, candidate: u64, energy_out: f64) -> f64 {
        let mut dot = 0.0;
        let mut energy_in = 0.0;
        for (offset, held) in self.search_overlap.iter().enumerate() {
            let input = self.source.frame(candidate + offset as u64);
            for (source, &previous) in input.into_iter().zip(held) {
                let source = f64::from(source);
                dot += source * f64::from(previous);
                energy_in += source * source;
            }
        }
        let denominator = (energy_in * energy_out).sqrt();
        if denominator > 1e-10 {
            return dot / denominator;
        }
        0.0
    }

    fn emit_frame(&mut self, output: &mut [&mut [f32]], offset: usize, rate: PlaybackRateRatio) {
        let mut mixed = self.pending[self.pending_offset].map(f64::from);
        let clock = self.clock.position_at(0);
        let rate_value = rate.get();
        let mut index = 0;
        while index < self.source.claims.len() {
            let mut claim = self.source.claims[index];
            if claim.cursor.is_none() && clock >= claim.onset as f64 {
                claim.cursor = Some(0.0);
            }
            if let Some(cursor) = claim.cursor {
                let position = claim.onset as f64 + cursor;
                if position >= claim.end as f64 {
                    self.source.claims.remove(index);
                    continue;
                }
                // The claim may outlive the available source on short inputs or
                // at EOF, so clamp the read and hold the last available frame;
                // process()'s needed computation stays unclamped to keep
                // requesting future source.
                let read_end = claim.end.min(self.source.end);
                let frame = self.source.frame(claim_read_index(position, read_end));
                let remaining = CLAIM_FRAMES as f64 - cursor;
                let weight = claim_weight(remaining);
                for (sum, sample) in mixed.iter_mut().zip(frame) {
                    *sum += f64::from(sample * weight);
                }
                let next_cursor = cursor + rate_value;
                if next_cursor >= CLAIM_FRAMES as f64
                    || claim.onset as f64 + next_cursor >= claim.end as f64
                {
                    self.source.claims.remove(index);
                    continue;
                }
                claim.cursor = Some(next_cursor);
            }
            self.source.claims[index] = claim;
            index += 1;
        }
        for (channel, sample) in output.iter_mut().zip(mixed) {
            channel[offset] = sample.clamp(-f64::from(f32::MAX), f64::from(f32::MAX)) as f32;
        }
        self.pending_offset += 1;
        self.clock.advance(rate);
    }
}

impl StreamingTimeStretchProcessor for WsolaProcessor {
    fn prepared(&self) -> &PreparedTimeStretch {
        &self.prepared
    }

    fn process(
        &mut self,
        request: ProcessRequest<'_, '_>,
    ) -> Result<ProcessReport, TimeStretchError> {
        validate_process_request(&self.prepared, &request)?;
        let mut report = ProcessReport {
            consumed_frames: 0,
            produced_frames: 0,
        };
        if self.draining {
            return Ok(report);
        }

        let input_frames = request.input_frame_count();
        let output_capacity = request.output_frame_capacity();
        let mut changes = request.ratio_changes.iter().peekable();
        while report.produced_frames < output_capacity {
            let change = changes
                .peek()
                .filter(|change| change.output_frame_offset == report.produced_frames);
            let rate = change.map_or(self.clock.rate, |change| change.playback_rate_ratio);
            let starts_hop = self.pending_offset == HOP;
            let mut needed = self.clock.end_of_next_frame(rate).ceil() as u64;
            if starts_hop {
                needed = needed.max(self.required_source_end());
            }
            let clock = self.clock.position_at(0);
            for claim in self.source.claims.iter() {
                // A fractional cursor reads its nearest source frame; a claim
                // that starts on this frame reads the onset frame.
                let position = match claim.cursor {
                    Some(cursor) => claim.onset as f64 + cursor,
                    None if clock >= claim.onset as f64 => claim.onset as f64,
                    None => continue,
                };
                needed = needed.max(claim_read_index(position, claim.end) + 1);
            }
            // Keep at most one next grain's lookahead, even when the caller offers a larger block.
            let missing = needed.saturating_sub(self.source.end) as usize;
            let count = missing.min(input_frames - report.consumed_frames);
            self.source
                .append(request.input, report.consumed_frames, count);
            report.consumed_frames += count;
            if self.source.end < needed {
                break;
            }

            if starts_hop {
                self.render_hop();
            }
            self.emit_frame(request.output, report.produced_frames, rate);
            report.produced_frames += 1;
            // Leave events beyond the returned prefix for the caller to resubmit.
            if change.is_some() {
                changes.next();
            }
        }

        Ok(report)
    }

    fn reset(&mut self, discontinuity: Discontinuity) -> Result<(), TimeStretchError> {
        if discontinuity.plan_generation != self.prepared.plan_generation() {
            return Err(TimeStretchError::StalePlan {
                prepared: self.prepared.plan_generation(),
                requested: discontinuity.plan_generation,
            });
        }
        self.prepared
            .validate_playback_rate_ratio(discontinuity.playback_rate_ratio)?;

        self.source.end = 0;
        self.source.quiet = QUIET_FRAMES;
        self.source.claim_end = 0;
        self.source.claims.clear();
        self.overlap.fill([0.0; 2]);
        self.search_overlap.fill([0.0; 2]);
        self.pending_offset = HOP;
        self.clock = SourceClock::new(discontinuity.playback_rate_ratio);
        self.previous_offset = 0;
        self.started = false;
        self.draining = false;
        Ok(())
    }

    fn drain(&mut self, request: DrainRequest<'_>) -> Result<DrainStatus, TimeStretchError> {
        self.prepared.validate_drain_request(&request)?;
        self.draining = true;

        let rate = self.clock.rate;
        let mut produced_frames = 0;
        while produced_frames < request.frame_capacity()
            && self.clock.end_of_next_frame(rate) <= self.source.end as f64
        {
            if self.pending_offset == HOP {
                self.render_hop();
            }
            self.emit_frame(request.output, produced_frames, rate);
            produced_frames += 1;
        }

        if self.clock.end_of_next_frame(rate) <= self.source.end as f64 {
            return Ok(DrainStatus::More { produced_frames });
        }
        Ok(DrainStatus::Complete { produced_frames })
    }
}
