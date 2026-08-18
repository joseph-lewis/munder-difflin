import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStore, selectedAgent } from '@/store/store';
import { toggleAppTheme } from '@/design/theme';
import { buildCommands, filterCommands, type Command, type CommandContext } from './registry';
import { useCommandPalette, paletteChordLabel } from './useCommandPalette';
import { anyOverlayOpen } from './overlayRegistry';

// The ⌘K command palette overlay. Mounts once at the app root; renders null
// until opened. Navigation + reversible actions only (see registry.ts).
//
// Accessibility: role="dialog" + aria-modal with focus CONTAINMENT (Tab cycles
// inside), a labelled combobox input driving an aria-activedescendant listbox,
// full keyboard nav (↑/↓/Home/End/Enter/Esc over ENABLED rows), focus moves to
// the input on open and restores to the prior element on DISMISS (not on
// execute — the destination surface owns focus then).

/** Deep-link into Settings using the app's established CustomEvent convention
 *  (App.tsx listens for `cth:open-settings`). */
function openSettings(section?: string): void {
  window.dispatchEvent(new CustomEvent('cth:open-settings', { detail: section ? { section } : {} }));
}

/** Dismiss any covering surface (fullscreen terminal/file, IDE) so a selection
 *  or tab-navigation is actually visible behind the palette. */
function clearCoveringSurfaces(): void {
  const s = useStore.getState();
  if (s.fullscreenAgentId) s.setFullscreen(null);
  if (s.fullscreenFilePath) s.setFullscreenFile(null);
  if (s.ideOpen) s.setIdeOpen(false);
}

export function CommandPalette(): JSX.Element | null {
  // Suppress opening while a blocking modal (Add Agent / Settings / quit /
  // task-detail) is up. Store-driven overlays are read live; App-local ones
  // (Settings, quit) announce themselves through the overlay registry.
  const blocked = useCallback((): boolean => {
    const s = useStore.getState();
    return s.addAgentOpen || s.taskDetailId !== null || anyOverlayOpen();
  }, []);
  const { open, close } = useCommandPalette(blocked);

  // Live state the commands act on. Subscribing here keeps the list fresh while
  // the palette is open (e.g. an agent spawns), and is cheap when it's closed.
  const agents = useStore((s) => s.agents);
  const selectedId = useStore((s) => s.selectedId);
  const ideOpen = useStore((s) => s.ideOpen);
  const select = useStore((s) => s.select);
  const setAddAgentOpen = useStore((s) => s.setAddAgentOpen);
  const setIdeOpen = useStore((s) => s.setIdeOpen);
  const requestCommandCenterTab = useStore((s) => s.requestCommandCenterTab);
  const current = useStore(selectedAgent);

  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // Element focused before the palette opened, to restore on DISMISS only.
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  // Set true when a command is executed, so the close-effect can decide whether
  // the destination surface established its own focus (if not, we still restore
  // so focus never gets stranded on <body>).
  const executedRef = useRef(false);
  // A command queued to run just after the palette closes/unmounts. Tracked (not
  // a bare setTimeout) so it can be cancelled on unmount.
  const pendingRunRef = useRef<(() => void) | null>(null);
  const pendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const godId = useMemo(() => agents.find((a) => a.isGod)?.id ?? null, [agents]);

  const ctx: CommandContext = useMemo(() => ({
    agents,
    selectedId,
    godId,
    focusAgent: (id: string) => { clearCoveringSurfaces(); select(id); },
    navigateCommandCenter: (tab: string) => {
      if (!godId) return;
      clearCoveringSurfaces();
      // Select the god first (the Command Center only renders for it), THEN
      // request the tab. `select` clears any pending ccTabRequest, so order
      // matters: request after selecting.
      select(godId);
      requestCommandCenterTab(tab);
    },
    openAddAgent: () => setAddAgentOpen(true),
    setIdeOpen,
    ideOpen,
    openSettings,
    toggleTheme: () => { void window.cth.updateConfig({ terminalTheme: toggleAppTheme() }); }
  }), [agents, selectedId, godId, select, setAddAgentOpen, setIdeOpen, ideOpen, requestCommandCenterTab]);

  const commands = useMemo(() => buildCommands(ctx), [ctx]);
  const results = useMemo(() => filterCommands(commands, query), [commands, query]);

  /** First enabled index at or after `from`, wrapping; -1 if none enabled. */
  const nextEnabled = useCallback((from: number, dir: 1 | -1): number => {
    const n = results.length;
    if (n === 0) return -1;
    for (let step = 0; step < n; step++) {
      const i = ((from + dir * step) % n + n) % n;
      if (results[i].enabled !== false) return i;
    }
    return -1;
  }, [results]);

  // Reset transient state each time the palette opens; capture focus to restore.
  useEffect(() => {
    if (!open) return;
    executedRef.current = false;
    restoreFocusRef.current = (document.activeElement as HTMLElement) ?? null;
    setQuery('');
    const id = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [open]);

  // Keep the active index on a valid ENABLED row as results change. Guards the
  // stale-index cases: shrunk list (index now out of range) and all-disabled
  // (no enabled row → -1, so aria-activedescendant is dropped).
  useEffect(() => {
    if (!open) return;
    setActiveIdx((i) => {
      const inRange = i >= 0 && i < results.length;
      if (inRange && results[i].enabled !== false) return i;
      return nextEnabled(inRange ? i : 0, 1);   // -1 when nothing is enabled
    });
  }, [open, results, nextEnabled]);

  // When the palette closes: run any queued command, then restore focus. On a
  // plain dismiss we always restore. On execute we restore ONLY if the command
  // did NOT move focus somewhere real (i.e. focus fell back to <body>), so a
  // theme-toggle / IDE-close never strands the keyboard on the document.
  useEffect(() => {
    if (open) return;
    const el = restoreFocusRef.current;
    restoreFocusRef.current = null;
    const executed = executedRef.current;
    executedRef.current = false;

    const pending = pendingRunRef.current;
    pendingRunRef.current = null;

    const finish = (): void => {
      const stranded = document.activeElement === document.body || document.activeElement === null;
      if ((!executed || stranded) && el && document.contains(el)) {
        try { el.focus(); } catch { /* no longer focusable — ignore */ }
      }
    };

    if (pending) {
      // Defer the effect a tick so the palette has fully unmounted before a
      // command opens another modal / moves focus, then reconcile focus.
      pendingTimerRef.current = setTimeout(() => {
        pendingTimerRef.current = null;
        try { pending(); } finally { finish(); }
      }, 0);
    } else {
      finish();
    }
  }, [open]);

  // Cancel a queued command if we unmount before it fires.
  useEffect(() => () => {
    if (pendingTimerRef.current) clearTimeout(pendingTimerRef.current);
  }, []);

  // Scroll the active row into view.
  useEffect(() => {
    if (!open) return;
    const row = listRef.current?.querySelector<HTMLElement>(`[data-idx="${activeIdx}"]`);
    row?.scrollIntoView({ block: 'nearest' });
  }, [activeIdx, open]);

  if (!open) return null;

  const runAt = (idx: number): void => {
    if (idx < 0) return;
    const cmd = results[idx] as Command | undefined;
    if (!cmd || cmd.enabled === false) return;
    // Queue the command and mark executed; the close-effect runs it after
    // unmount and reconciles focus. Tracked so unmount can cancel it.
    executedRef.current = true;
    pendingRunRef.current = () => cmd.run();
    close();
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    // While an IME candidate is composing, Enter/Escape belong to the IME. Stop
    // Escape from bubbling (so it doesn't close a surface behind us) but let the
    // IME keep its default; everything else passes through to the composer.
    if (e.nativeEvent.isComposing || e.keyCode === 229) {
      if (e.key === 'Escape') e.stopPropagation();
      return;
    }
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        setActiveIdx((i) => { const n = nextEnabled(i + 1, 1); return n === -1 ? i : n; });
        break;
      case 'ArrowUp':
        e.preventDefault();
        setActiveIdx((i) => { const n = nextEnabled(i - 1, -1); return n === -1 ? i : n; });
        break;
      case 'Home':
        e.preventDefault();
        setActiveIdx(() => nextEnabled(0, 1));
        break;
      case 'End':
        e.preventDefault();
        setActiveIdx(() => nextEnabled(results.length - 1, -1));
        break;
      case 'Enter':
        e.preventDefault();
        runAt(activeIdx);
        break;
      case 'Escape':
        // Consume it fully so an underlying fullscreen/IDE Escape handler (which
        // doesn't check defaultPrevented) doesn't ALSO close when we do.
        e.preventDefault();
        e.stopPropagation();
        close();
        break;
      case 'Tab':
        // Focus containment: the input is the only tabbable control, so keep
        // focus here rather than letting Tab escape to the app behind.
        e.preventDefault();
        inputRef.current?.focus();
        break;
      default:
        break;
    }
  };

  const hasResults = results.length > 0;

  return (
    <div
      role="presentation"
      onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}
      style={{
        position: 'fixed', inset: 0, zIndex: 9000,
        display: 'flex', alignItems: 'flex-start', justifyContent: 'center',
        paddingTop: '12vh',
        background: 'rgba(20, 19, 32, 0.32)'
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        onMouseDown={(e) => e.stopPropagation()}
        style={{
          width: 'min(560px, 92vw)',
          maxHeight: '64vh',
          display: 'flex', flexDirection: 'column',
          background: 'var(--cth-cream-100)',
          boxShadow: '4px 4px 0 rgba(20,19,32,0.28), inset 0 0 0 1px var(--cth-ink-300)'
        }}
      >
        {/* Search input */}
        <div style={{
          display: 'flex', alignItems: 'center', gap: 8,
          padding: 12, borderBottom: '1px solid var(--cth-ink-300)'
        }}>
          <span aria-hidden style={{ fontFamily: 'var(--cth-font-ui)', fontSize: 12, color: 'var(--cth-ink-500)' }}>
            {paletteChordLabel()}
          </span>
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="cth-cmd-list"
            aria-activedescendant={activeIdx >= 0 ? `cth-cmd-${activeIdx}` : undefined}
            aria-autocomplete="list"
            aria-label="Type a command"
            placeholder="Type a command…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKeyDown}
            spellCheck={false}
            autoComplete="off"
            style={{
              flex: 1, border: 'none', outline: 'none', background: 'transparent',
              fontFamily: 'var(--cth-font-ui)', fontSize: 15, color: 'var(--cth-ink-900)'
            }}
          />
          {current && (
            <span style={{ fontFamily: 'var(--cth-font-ui)', fontSize: 11, color: 'var(--cth-ink-500)' }}>
              {current.name}
            </span>
          )}
        </div>

        {/* Results */}
        <div
          ref={listRef}
          id="cth-cmd-list"
          role="listbox"
          aria-label="Commands"
          style={{ overflowY: 'auto', padding: 4 }}
        >
          {results.map((cmd, idx) => {
            const active = idx === activeIdx;
            const disabled = cmd.enabled === false;
            return (
              <div
                key={cmd.id}
                id={`cth-cmd-${idx}`}
                data-idx={idx}
                role="option"
                aria-selected={active}
                aria-disabled={disabled || undefined}
                onMouseEnter={() => { if (!disabled) setActiveIdx(idx); }}
                onMouseDown={(e) => { e.preventDefault(); runAt(idx); }}
                style={{
                  display: 'flex', alignItems: 'center', gap: 8,
                  padding: 8, cursor: disabled ? 'default' : 'pointer',
                  background: active ? 'var(--cth-lemon-light)' : 'transparent',
                  opacity: disabled ? 0.45 : 1
                }}
              >
                {cmd.group && (
                  <span style={{
                    fontFamily: 'var(--cth-font-ui)', fontSize: 11,
                    color: 'var(--cth-ink-500)', minWidth: 64
                  }}>
                    {cmd.group}
                  </span>
                )}
                <span style={{ flex: 1, fontFamily: 'var(--cth-font-ui)', fontSize: 14, color: 'var(--cth-ink-900)' }}>
                  {cmd.title}
                </span>
                {cmd.hint && (
                  <span style={{ fontFamily: 'var(--cth-font-ui)', fontSize: 11, color: 'var(--cth-ink-500)' }}>
                    {cmd.hint}
                  </span>
                )}
              </div>
            );
          })}
        </div>

        {/* Empty state — a live region so screen readers announce it, kept OUT
            of the listbox so it isn't mistaken for an option. */}
        {!hasResults && (
          <div
            role="status"
            aria-live="polite"
            style={{ padding: 16, fontFamily: 'var(--cth-font-ui)', fontSize: 13, color: 'var(--cth-ink-500)' }}
          >
            No matching commands
          </div>
        )}
      </div>
    </div>
  );
}
