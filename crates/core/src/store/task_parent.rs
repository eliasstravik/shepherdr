//! First-line task parents and the lock shared by attaching a child and clearing its parent.
use std::sync::LazyLock;

use regex::Regex;

use super::{files::with_lock, keys::{id_of_key, repo_keys, Keys}, tasks::{get, shared, ListOpts}};
use crate::err::Res;
use crate::json::*;

static PARENT_REF: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^Parent:\s*([A-Za-z][A-Za-z0-9]{1,4}-[0-9]+|[A-Za-z0-9][A-Za-z0-9_.-]*/[0-9]+)(?-u:\b)").expect("parent reference pattern")
});

pub(super) fn reference(description: &str) -> Option<&str> {
    let line = description.lines().next()?;
    if !line.starts_with("Parent:") { return None; }
    PARENT_REF.captures(line)?.get(1).map(|part| part.as_str())
}

fn resolve(reference: &str, keys: &Keys) -> Option<String> {
    if reference.contains('/') { return Some(reference.into()); }
    let id = id_of_key(reference, Some(keys));
    (!id.is_empty()).then_some(id)
}

fn points_to(description: &str, parent: &str, keys: &Keys) -> bool {
    reference(description).is_some_and(|reference| {
        reference == parent || resolve(reference, keys).as_deref() == Some(parent)
    })
}

/// Whether the description still names the expected, existing parent.
pub fn matches(description: &str, parent: &str) -> bool {
    points_to(description, parent, &repo_keys()) && get(parent).is_some()
}

pub fn with_children_lock<T>(parent: &str, f: impl FnOnce() -> Res<T>) -> Res<T> {
    with_lock(&format!("task-children:{parent}"), f)
}

/// A remaining child also counts when it is archived. Call while holding the parent's children lock.
pub fn remaining_child(parent: &str) -> Option<String> {
    let keys = repo_keys();
    shared(ListOpts { include_archived: true, ..Default::default() }).iter()
        .find(|task| task.s("id") != parent && points_to(task.s("description"), parent, &keys))
        .map(|task| task.t("id"))
}

/// Publish a new parent link under the same lock as guarded parent removal.
pub(super) fn publish<T>(id: &str, before: Option<&str>, after: Option<&str>, write: impl FnOnce() -> Res<T>) -> Res<T> {
    if before == after { return write(); }
    let Some(parent) = after.and_then(|reference| resolve(reference, &repo_keys())) else { return write(); };
    if parent == id { return write(); }
    with_children_lock(&parent, || {
        if get(&parent).is_none() { crate::fail!("Cannot attach {id}: parent {parent} no longer exists."); }
        write()
    })
}
