//! Tests for this built-in body, grouped by its render and control subjects.

mod fixtures;
mod native_model;
mod render;
#[cfg(debug_assertions)]
mod alloc_guards;

use super::*;
use fixtures::*;
