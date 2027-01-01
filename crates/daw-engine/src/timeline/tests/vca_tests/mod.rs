//! VCA graph tests: control-only gain/mute/solo state and its render effect.
//! Shared fakes and render helpers live in `support`; the send/mix paths and
//! the mute/solo cascade laws have their own subject files.

use super::*;
use crate::pdc::{CompensationDelay, MAX_COMPENSATION_FRAMES};
use crate::plugin_slot::{ClapAuxOutputs, DetectorInput};
use crate::scheduler::StripPeak;
use support::*;

mod cascades;
mod sends;
mod support;
