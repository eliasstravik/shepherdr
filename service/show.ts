// An agent shows the person an artifact (`shepherdr-artifact open <id>`, SHEP-99): it sets the core label shepherdr.show =
// { id, at, artifact } on its own terminal, which this service hears at once, the agent here or on another machine (as
// shepherdr-task alert's shepherdr.alert). Only the machine that serves the web app acts on it: the page the person used last,
// while on screen, opens the artifact when it shows that agent's chat or task; in anything else it says so in a small
// notice with Open, never over what the person has open (#1767). None on screen: nothing opens (the artifact is in its chat and under Artifacts all the same).

export const SHOW = "shepherdr.show";
/** an ask older than this is stale when heard (a service started late, a label left from before) */
export const SHOW_FRESH = 2 * 60_000;

/** machine: the asking terminal's (null: this one), where the artifact is */
export type ShowAsk = { id: string; at: number; artifact: string; machine: string | null };
/** an ask with the agent's own address, for whose chat it is (#1767) */
export type ShowNow = ShowAsk & { by: string };

/** A terminal's ask to show an artifact (its shepherdr.show label), or null. */
export function showAsk(t: { address?: string; labels?: Record<string, string> | null } | null | undefined): ShowAsk | null {
  let a: any = null;
  try { a = JSON.parse(t?.labels?.[SHOW] ?? "null"); } catch { return null; }
  if (!a || typeof a.id !== "string" || !a.id || typeof a.artifact !== "string" || !/^\w[\w.-]{0,119}$/.test(a.artifact)) return null;
  const cut = t?.address?.indexOf("/") ?? -1;
  return { id: a.id.slice(0, 64), at: Number(a.at) || 0, artifact: a.artifact, machine: cut > 0 ? t!.address!.slice(0, cut) : null };
}

/** Follows the terminals' asks: each new, fresh one once (an ask already set when it starts is never shown). */
export class Shows {
  private done = new Set<string>();
  private primed = false;

  constructor(private now = () => Date.now()) {}

  /** The asks to show now, from every terminal's labels. */
  take(terminals: Iterable<{ address?: string; labels?: Record<string, string> | null }>): ShowNow[] {
    const out: ShowNow[] = [];
    for (const t of terminals) {
      const a = showAsk(t);
      if (!a || this.done.has(a.id)) continue;
      this.done.add(a.id);
      if (this.primed && Math.abs(this.now() - a.at) < SHOW_FRESH) out.push({ ...a, by: t.address ?? "" });
    }
    this.primed = true;
    return out;
  }
}

