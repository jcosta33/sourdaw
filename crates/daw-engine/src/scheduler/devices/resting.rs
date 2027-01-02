//! Silence-resting primitives, policies, and per-slot holdover gates.

use crate::scheduler::devices::registry::PluginCore;

/// Return the index of the first frame in `0..frames` with any non-zero
/// sample in either channel.
///
/// Non-finite samples (`NaN`, `±inf`) satisfy `sample != 0.0` and wake devices
/// immediately so sanitization paths still run.
#[inline]
pub(crate) fn first_nonzero_frame(left: &[f32], right: &[f32], frames: usize) -> Option<usize> {
    let limit = frames.min(left.len()).min(right.len());
    left[..limit]
        .iter()
        .zip(&right[..limit])
        .position(|(&l, &r)| l != 0.0 || r != 0.0)
}

const OUTPUT_QUIET_THRESHOLD: f32 = 1e-12;

/// Answer whether every frame in `0..frames` is exactly zero on both channels.
#[inline]
pub(crate) fn is_block_silent(left: &[f32], right: &[f32], frames: usize) -> bool {
    first_nonzero_frame(left, right, frames).is_none()
}

/// Answer whether every frame in `0..frames` has decayed to `<= 1e-12` (`-240 dBFS`)
/// on both channels, ignoring IEEE 754 subnormals from unflushed filters while
/// treating non-finite samples (`NaN`, `±inf`) and dither/noise floors as active.
#[inline]
pub(in crate::scheduler) fn is_output_quiet(left: &[f32], right: &[f32], frames: usize) -> bool {
    let limit = frames.min(left.len()).min(right.len());
    left[..limit]
        .iter()
        .zip(&right[..limit])
        .all(|(&l, &r)| l.abs() <= OUTPUT_QUIET_THRESHOLD && r.abs() <= OUTPUT_QUIET_THRESHOLD)
}

/// How the scheduler manages silence resting for a processing core.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(in crate::scheduler) enum EffectRestPolicy {
    /// Never skip processing (free-running modulation or external host lifecycle).
    AlwaysActive,
    /// Skip processing after `holdover_frames` consecutive silent input+output frames.
    QuietHoldover { holdover_frames: usize },
    /// The body owns its own lifecycle or exact sample-accurate wake gate.
    SelfManaged,
}

/// Per-slot holdover gate for [`EffectRestPolicy::QuietHoldover`] devices.
///
/// Starts awake (`resting = false`) so any newly loaded device with
/// self-generating output (such as dither or vintage noise) must prove silent
/// output across its full holdover window before ever resting.
#[derive(Clone, Copy, Debug, Default)]
pub(in crate::scheduler) struct EffectRestGate {
    resting: bool,
    quiet_frames: usize,
    #[cfg(test)]
    pub(in crate::scheduler) rested_blocks: u64,
}

impl EffectRestGate {
    #[inline]
    pub(in crate::scheduler) const fn new() -> Self {
        Self {
            resting: false,
            quiet_frames: 0,
            #[cfg(test)]
            rested_blocks: 0,
        }
    }

    /// Wake the gate immediately, requiring a fresh holdover window before resting.
    #[inline]
    pub(in crate::scheduler) fn wake(&mut self) {
        self.resting = false;
        self.quiet_frames = 0;
    }

    /// Decide whether the current block can skip `process_block`, waking on
    /// non-silent input or non-holdover policies.
    #[inline]
    pub(in crate::scheduler) fn should_skip(
        &mut self,
        policy: EffectRestPolicy,
        input_silent: bool,
    ) -> bool {
        if !matches!(policy, EffectRestPolicy::QuietHoldover { .. }) {
            self.wake();
            return false;
        }
        if self.resting && input_silent {
            #[cfg(test)]
            {
                self.rested_blocks += 1;
            }
            return true;
        }
        if !input_silent {
            self.wake();
        }
        false
    }

    /// Update the holdover counter after a processed block completes.
    #[inline]
    pub(in crate::scheduler) fn record_processed(
        &mut self,
        policy: EffectRestPolicy,
        input_silent: bool,
        output_silent: bool,
        frames: usize,
    ) {
        match policy {
            EffectRestPolicy::QuietHoldover { holdover_frames } => {
                if input_silent && output_silent {
                    self.quiet_frames = self.quiet_frames.saturating_add(frames);
                    if self.quiet_frames >= holdover_frames {
                        self.resting = true;
                    }
                } else {
                    self.wake();
                }
            }
            EffectRestPolicy::AlwaysActive | EffectRestPolicy::SelfManaged => {
                self.wake();
            }
        }
    }

    #[cfg(test)]
    #[inline]
    pub(in crate::scheduler) const fn is_resting(&self) -> bool {
        self.resting
    }
}

impl PluginCore {
    /// Resting policy and holdover duration for this processing core.
    #[inline]
    pub(in crate::scheduler) fn rest_policy(&self, sample_rate: f32) -> EffectRestPolicy {
        let rate = sample_rate.max(1.0);
        match self {
            Self::TransientShaper(_) => EffectRestPolicy::QuietHoldover {
                holdover_frames: rate.ceil() as usize,
            },
            Self::Gluten(body) => EffectRestPolicy::QuietHoldover {
                holdover_frames: body.quiet_holdover_frames(rate),
            },
            Self::Crust(body) => EffectRestPolicy::QuietHoldover {
                holdover_frames: body.quiet_holdover_frames(rate),
            },
            Self::Knead(engine) => {
                if engine.shift_semitones != 0.0
                    || engine.applied_shift_semitones() != 0.0
                    || engine.always_analyze
                {
                    EffectRestPolicy::AlwaysActive
                } else {
                    EffectRestPolicy::QuietHoldover {
                        holdover_frames: engine.latency_samples() as usize
                            + (rate * 0.25).ceil() as usize,
                    }
                }
            }
            Self::Grinder(body) => body.rest_policy(rate),
            Self::Proof(body) => EffectRestPolicy::QuietHoldover {
                holdover_frames: body.quiet_holdover_frames(rate),
            },
            Self::DutchOven(body) => {
                if body.has_modulation() || body.is_reverse() {
                    EffectRestPolicy::AlwaysActive
                } else {
                    EffectRestPolicy::QuietHoldover {
                        holdover_frames: body.latency_samples() as usize
                            + (rate * 0.6).ceil() as usize,
                    }
                }
            }
            Self::Scoring(_) => EffectRestPolicy::QuietHoldover {
                holdover_frames: (rate * 1.5).ceil() as usize,
            },
            Self::Bacteria(_) | Self::Levain(_) | Self::Native(_) => EffectRestPolicy::AlwaysActive,
            Self::Fermenter(_)
            | Self::Toaster(_)
            | Self::GrandBoule(_)
            | Self::StockGain(_)
            | Self::StockEq(_)
            | Self::StockFilter(_)
            | Self::StockDelay(_)
            | Self::StockBitcrusher(_)
            | Self::StockModulation(_) => EffectRestPolicy::SelfManaged,
        }
    }
}
