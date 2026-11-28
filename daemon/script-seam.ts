// daemon/script-seam.ts — KIND-SCRIPT-SEAM: where a writing script that the user's settings or a session grant waived is
// handed to the script guard (K5, helper A2's daemon/script-guard.ts, connected by the lead).
//
// Invariant: a waived script runs only under the guard. This function returns the extra arguments that make the
// extension run the script guarded, or undefined while no guard is connected; the broker then keeps the script HELD,
// with its card, exactly as an unwaived one. It is never asked for a script the user approved on a card (that runs as
// today), nor for one on a money or account address, a deny-rule host or an address the user protected (K5.1: kinds.ts
// gives those kinds that never allow, so they never reach here).
import type { ChromeParams } from '../shared/protocol.ts';
import type { Policy } from './policy.ts';

export interface WaivedScript {
  tab: number;
  // The tab's address, query included, as the gates judged it.
  pageURL: string;
  expression: string;
  // Who waived it: the user's switch or site entry (`setting`, with the site when a site entry decided) or this chat's grant.
  by: { setting: 'script'; site?: string } | { grant: string };
  // The settings in force, so the guard judges what the script presses as the gated tools would.
  policy: Policy;
}
export function guardWaivedScript(_script: WaivedScript): Partial<ChromeParams> | undefined {
  return undefined;
}
