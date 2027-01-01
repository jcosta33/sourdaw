//! Tests for this built-in body, grouped by its render and control subjects.

#[cfg(debug_assertions)]
mod alloc_guards;
mod damper;
mod fixtures;
mod live_control;
mod panic;
mod pedals;
mod preview;
mod render;
mod scheduled_cc;

use fixtures::*;
