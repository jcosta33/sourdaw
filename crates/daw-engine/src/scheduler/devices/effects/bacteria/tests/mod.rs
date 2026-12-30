//! Tests for this built-in body, grouped by its render and control subjects.

#[cfg(debug_assertions)]
mod alloc_guards;
#[cfg(debug_assertions)]
mod alloc_guards_common;
#[cfg(debug_assertions)]
mod alloc_guards_control;
mod body;
mod fixtures;
mod latency;

use fixtures::*;
