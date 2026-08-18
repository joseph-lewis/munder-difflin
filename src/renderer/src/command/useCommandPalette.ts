import { useEffect, useState, useCallback } from 'react';

// The single global shortcut layer for the command palette.
//
// Precedence rules (deliberately conservative so we never eat a keystroke the
// user meant for a terminal, editor, or the OS):
//
//  • The palette opens on ⌘K (macOS) / Ctrl+K (Windows/Linux). We require the
//    platform accelerator, so a bare "k" typed into a terminal or a text field
//    is never intercepted. Shift+accelerator+K is a DIFFERENT shortcut and is
//    left alone. Auto-repeat (holding the chord) is ignored.
//  • We listen in the BUBBLE phase and bail if the event was already
//    defaultPrevented, so an xterm/Monaco/CodeMirror handler that binds
//    Ctrl/⌘K (e.g. xterm's kill-to-end-of-line on some setups) wins. We also
//    explicitly skip when the event target is an editor/terminal/editable
//    surface — the palette is intentionally the LOWEST-priority global.
//  • We ignore the chord while an IME composition is in flight
//    (`event.isComposing` / keyCode 229) — some IMEs use Ctrl/⌘ chords.
//  • Opening is suppressed while a blocking overlay is up (via the injected
//    `blocked` predicate), so ⌘K can't stack the palette over a modal whose own
//    Escape/focus handling would then conflict. Closing is always allowed.
//  • Escape closes it (handled inside the palette component, not here).

/** Pure classification of a keydown for the palette chord. Exported for unit
 *  tests (no DOM required). Returns whether this event is the toggle chord. */
export function classifyPaletteKey(
  e: Pick<KeyboardEvent, 'key' | 'altKey' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'repeat'>,
  mac: boolean
): boolean {
  if (e.repeat) return false;                       // holding the chord must not re-toggle
  if (e.shiftKey || e.altKey) return false;         // ⇧/⌥ chords are distinct shortcuts
  if (typeof e.key !== 'string' || e.key.toLowerCase() !== 'k') return false;
  // Require the platform accelerator, and reject the OTHER modifier (that's
  // usually an OS/app chord we shouldn't steal).
  return mac ? (e.metaKey && !e.ctrlKey) : (e.ctrlKey && !e.metaKey);
}

let cachedMac: boolean | null = null;
export function isMac(): boolean {
  if (cachedMac !== null) return cachedMac;
  if (typeof navigator === 'undefined') return (cachedMac = false);
  const plat = (navigator as unknown as { platform?: string }).platform ?? '';
  cachedMac = /Mac|iP(hone|ad|od)/.test(plat) || /Mac OS X/.test(navigator.userAgent);
  return cachedMac;
}

/** The human-readable chord label for the current platform ("⌘K" / "Ctrl K"). */
export function paletteChordLabel(): string {
  return isMac() ? '⌘K' : 'Ctrl K';
}

/** Return true while an IME is composing (so we don't hijack a compose chord). */
function isComposing(e: KeyboardEvent): boolean {
  return e.isComposing === true || e.keyCode === 229;
}

/** True when the event originated inside a surface that owns its own keyboard —
 *  a terminal (xterm), a code editor (Monaco/CodeMirror), or any text input.
 *  We never open the palette from those, so their own Ctrl/⌘K bindings win. */
function targetOwnsKeyboard(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return false; // inputs: chord still fine
  // contenteditable regions (Monaco/CodeMirror surfaces are contenteditable or
  // host a textarea) and xterm's screen own their keyboard.
  if (target.isContentEditable) return true;
  if (target.closest('.xterm, .monaco-editor, .cm-editor')) return true;
  return false;
}

export interface CommandPaletteToggle {
  open: boolean;
  setOpen: (open: boolean) => void;
  close: () => void;
}

/**
 * Wire the global ⌘K / Ctrl+K toggle and return the palette's open state.
 *
 * @param blocked predicate consulted at keydown time; when it returns true and
 *   the palette is CLOSED, the chord is ignored (so we don't stack over a modal).
 *   Closing an already-open palette is always allowed.
 */
export function useCommandPalette(blocked?: () => boolean): CommandPaletteToggle {
  const [open, setOpen] = useState(false);

  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented) return;               // an editor/terminal already claimed it
      if (isComposing(e)) return;
      if (!classifyPaletteKey(e, isMac())) return;

      setOpen((wasOpen) => {
        // Always allow closing. For opening, defer to focus + blocked policy.
        if (wasOpen) { e.preventDefault(); return false; }
        if (targetOwnsKeyboard(e.target)) return false;   // let the editor keep ⌘K
        if (blocked?.()) return false;                    // a modal is up
        e.preventDefault();
        return true;
      });
    };
    // Bubble phase: editor/terminal handlers get first crack and can
    // defaultPrevented/stopPropagation to keep their own binding.
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [blocked]);

  // If a blocking overlay appears AFTER the palette is already open (a quit
  // request, a hire-import modal), close the palette so it can't sit on top of
  // a modal whose own Escape/focus handling would conflict. Polls on a rАF loop
  // only while open — cheap, and avoids wiring a subscription into every
  // possible blocker source (store + registry + App-local state).
  useEffect(() => {
    if (!open || !blocked) return;
    let raf = 0;
    const tick = (): void => {
      if (blocked()) { setOpen(false); return; }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [open, blocked]);

  return { open, setOpen, close };
}
