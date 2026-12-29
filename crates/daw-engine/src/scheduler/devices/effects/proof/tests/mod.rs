//! Tests for this built-in body, grouped by its render and control subjects.

mod fixtures;
mod chain;
mod live;
#[cfg(debug_assertions)]
mod alloc_guards;

use super::*;
use fixtures::*;
