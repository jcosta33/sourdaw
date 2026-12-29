//! Tests for this built-in body, grouped by its render and control subjects.

mod fixtures;
mod latency;
mod body;
#[cfg(debug_assertions)]
mod alloc_guards_common;
#[cfg(debug_assertions)]
mod alloc_guards;
#[cfg(debug_assertions)]
mod alloc_guards_control;

use super::*;
use fixtures::*;
