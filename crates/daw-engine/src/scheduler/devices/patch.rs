//! Patch-order mechanics shared by every body that declares precedence keys.

/// The patch key that aims every per-layer parameter write: `active_layer`
/// selects the layer, so a patch applies it before the writes it routes and
/// every later live write then addresses the same layer.
///
/// The instrument bounds the selection by its own layer capacity, not by
/// `num_layers` — the two never read each other — so a selection past the
/// count is a patch defect that the render leaves inaudible, not something
/// this ordering can repair.
///
/// Named here because [`BuiltinEffectType::patch_precedence`] returns it as
/// the Fermenter's whole precedence law, and [`precedence_first`] is what
/// orders a patch around whatever a body's `patch_precedence` names; the
/// instrument's own `set_param` is the only other place the word means
/// anything.
pub(in crate::scheduler::devices) const LAYER_ROUTING_KEY: &str = "active_layer";

/// `patch` reordered so every entry naming one of `first`'s keys comes
/// first, in `first`'s own order, and everything else follows in patch
/// order.
///
/// Public and generic over how an entry spells its name, because the law is
/// the ordering rather than the shape of one caller's patch — and generic
/// over which keys lead and why, because that differs by body:
/// [`BuiltinEffectType::patch_precedence`] states them, so a Fermenter's
/// `active_layer` and a Gluten's macro keys share one mechanism rather than
/// two copies that could drift apart. A record off the wire has no order of
/// its own, and every caller that builds a patch from one — a body's own
/// `load_patch`, and the graph mapper's immediate parameter batch — reuses
/// this rather than reordering it again. `name` is a function pointer so
/// every filter below can hold it; an entry it spells as `None` names no key
/// and follows in patch order with the rest.
pub fn precedence_first<'a, T: Copy>(
    patch: &'a [(T, f32)],
    name: fn(&T) -> Option<&str>,
    first: &'static [&'static str],
) -> impl Iterator<Item = (T, f32)> + 'a {
    let led = first.iter().flat_map(move |key| {
        patch
            .iter()
            .filter(move |(entry, _)| name(entry) == Some(*key))
    });
    let rest = patch
        .iter()
        .filter(move |(entry, _)| !first.iter().any(|key| name(entry) == Some(*key)));
    led.chain(rest).copied()
}
