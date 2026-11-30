// Names Shepherdr used before 3.2.27, when its own tools, tags and labels still said "herdr-" (Herdr's name, not
// ours). Only to read what was written before then and can't be rewritten: an agent's own session log (its tags
// <herdr-news>…, its `herdr-task …` commands). Everything else was moved over on update (shepherdr_task/rename.py);
// test/test_repo.py allows the old names nowhere but here, rename.py and the changelog.
const TAG = /(<\/?|&lt;\/?)herdr-(?!core\b|app\b)/g;
const TOOL = /\bherdr-(task|artifact|secret|browser|desktop|mcp)\b/g;

/** A raw log line or text with the old names read as today's. */
export const modernNames = (s) => (typeof s === "string" && s.includes("herdr-") ? s.replace(TAG, "$1shepherdr-").replace(TOOL, "shepherdr-$1") : s);
