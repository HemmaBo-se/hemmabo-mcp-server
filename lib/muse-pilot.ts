/**
 * Isolated, single-user simulator. No exported instance, external store or
 * production wiring. Only a trusted UI in the harness can approve a quote.
 * Passing an "approved" tool argument cannot do so. Never share across users.
 */
import { randomUUID } from "node:crypto";

type Action = "book" | "cancel";
type Pending = { action: Action; id: string; facts: string; until: number; attempt?: string };

export class MusePilot {
  #pending?: Pending;
  constructor(readonly seller: Readonly<{ domain: string; label: string }>) {
    this.seller = Object.freeze({ ...seller });
  }

  present(action: Action, facts: string, until: number): string {
    const id = randomUUID();
    this.#pending = { id, action, facts, until };
    return id;
  }

  // This method is deliberately absent from the tool dispatcher.
  confirm(action: Action, id: string, attempt: string, now: number): boolean {
    const q = this.#pending;
    if (!q || !attempt || q.attempt || q.id !== id || q.action !== action || !(now < q.until)) return false;
    q.attempt = attempt;
    return true;
  }

  consume(action: Action, attempt: string, facts: string, now: number): number | undefined {
    const q = this.#pending;
    if (!q || !attempt || q.action !== action || q.attempt !== attempt) return;
    this.#pending = undefined;
    if (q.facts === facts && now < q.until) return q.until;
  }
}
