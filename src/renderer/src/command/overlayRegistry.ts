// A tiny, framework-free registry of open "blocking" overlays (modals that own
// the keyboard while up). The command palette consults it so ⌘K never opens on
// top of a modal whose own Escape/focus handling would then conflict with the
// palette's.
//
// Why a registry and not DOM-sniffing: MD's existing modals (Add Agent,
// Settings, quit warning) render as plain `position:fixed; inset:0` overlays
// WITHOUT a consistent role="dialog"/aria-modal marker, so there's nothing
// reliable to query. A few of them also live in App-local React state, not the
// store, so the store alone can't see them either. This module is the one place
// every blocking overlay can announce itself, regardless of where its state
// lives.
//
// Store-driven overlays (fullscreen terminal/file, IDE, task detail, add-agent)
// are ALSO visible via the store; the palette reads those directly. This
// registry is primarily for the App-local ones (Settings, quit) — but any
// overlay may register and it's counted once by id (idempotent).

const openOverlays = new Set<string>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

/** Mark a blocking overlay open. Idempotent per id. */
export function pushOverlay(id: string): void {
  if (openOverlays.has(id)) return;
  openOverlays.add(id);
  emit();
}

/** Mark a blocking overlay closed. Safe to call for an id that isn't open. */
export function popOverlay(id: string): void {
  if (!openOverlays.delete(id)) return;
  emit();
}

/** True if any blocking overlay registered here is currently open. */
export function anyOverlayOpen(): boolean {
  return openOverlays.size > 0;
}

/** Subscribe to open/close transitions (unused by the palette today, but lets a
 *  future coordinator react). Returns an unsubscribe fn. */
export function subscribeOverlays(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
