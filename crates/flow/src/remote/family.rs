//! Task family actions check parenthood and archive's stop permission under the task's write lock.
use std::sync::LazyLock;

use regex::Regex;

use crate::actions::{archive, talk};
use crate::err::Res;
use crate::json::*;
use crate::store::{files::with_task_lock, keys::{id_of_key, repo_keys}, tasks::get};

static PARENT_REF: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^Parent:\s*([A-Za-z][A-Za-z0-9]{1,4}-[0-9]+|[A-Za-z0-9][A-Za-z0-9_.-]*/[0-9]+)(?-u:\b)").expect("parent reference pattern")
});

pub(super) fn act(id: &str, req: &Value) -> Res<Value> {
    if req.s("id") != id { crate::fail!("Guarded actions need the board task ID."); }
    let clear = req.s("action") == "guarded-clear";
    let parent = match req.get("parent") {
        Some(Value::String(parent)) if !parent.is_empty() && parent != id => Some(parent.as_str()),
        Some(Value::Null) if !clear => None,
        _ => crate::fail!("A guarded child action needs its expected parent ID."),
    };
    let stop = match (clear, req.get("stop")) {
        (true, None) => false,
        (false, Some(Value::Bool(stop))) => *stop,
        _ => crate::fail!("A guarded archive needs a boolean stop choice."),
    };
    // The write lock is reentrant for the board operations below. A describe or merge approval
    // that wins the lock first is seen here. One that waits cannot change the task during the deed.
    with_task_lock(id, 2000, || {
        let Some(task) = get(id) else { return Ok(moved(id)); };
        if parent.is_some_and(|parent| !has_parent(task.s("description"), parent)) { return Ok(moved(id)); }
        if clear {
            let (cid, kept, ends) = archive::clear(id)?;
            return Ok(json!({ "ok": true, "msg": archive::clear_message(&cid, &kept, &ends) }));
        }
        archive_task(id, &task, stop)
    })
}

fn moved(id: &str) -> Value {
    json!({ "ok": false, "code": "board_task_moved", "msg": format!("{id} is no longer a child of the expected parent.") })
}

fn has_parent(description: &str, parent: &str) -> bool {
    let line = description.lines().next().unwrap_or("");
    let Some(reference) = PARENT_REF.captures(line).and_then(|parts| parts.get(1)).map(|part| part.as_str()) else { return false; };
    (reference == parent || id_of_key(reference, Some(&repo_keys())) == parent) && get(parent).is_some()
}

fn archive_task(id: &str, task: &Obj, stop: bool) -> Res<Value> {
    let stopped = if stop && archive::can_stop_to_archive(task) {
        let result = talk::stop(id)?;
        talk::stopped(&format!("{id}: stopped"), &result.msg)
    } else { String::new() };
    Ok(match archive::archive(id) {
        Ok(_) => json!({ "ok": true, "msg": format!("{id}: archived"), "stopped": stopped }),
        Err(e) => json!({ "ok": false, "msg": e.msg, "stopped": stopped }),
    })
}
