//! Tests for this built-in body, grouped by its render and control subjects.

mod fixtures;
mod preview;
mod render;
mod pedals;
mod damper;
mod panic;
mod scheduled_cc;
mod live_control;
#[cfg(debug_assertions)]
mod alloc_guards;

use super::*;
use fixtures::*;
