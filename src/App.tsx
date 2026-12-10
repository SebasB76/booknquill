import type { Editor } from "@tiptap/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "./components/Icon";
import { InkBar } from "./components/InkBar";
import { ThemePicker } from "./components/ThemePicker";
import { NoteEditor, focusEditor, insertImage } from "./editor/NoteEditor";
import { EditorBoundary } from "./editor/EditorBoundary";
import type { InkTool } from "./editor/Ink";
import { setImageRoot } from "./editor/NoteImage";
import { api, onNewNote, onNotesChanged, printNote, type Highlight, type NoteInfo, type SearchHit } from "./lib/backend";
import { onNotify } from "./lib/notify";
import { titleOf, wordCount } from "./lib/markdown";
import { applyZoom, savedZoom, stepZoom } from "./lib/zoom";

type Tab = {
  id: string;
  /** null until the first character is written. */
  file: string | null;
  /** What the editor shows; changes only on open or external reload. */
  markdown: string;
  version: number;
  /** Last content known to be on disk. */
  saved: string;
  draft: string;
  saving: boolean;
};

const SAVE_DELAY_MS = 500;
const SEARCH_DELAY_MS = 120;
let nextId = 1;
const newTab = (): Tab => ({ id: `t${nextId++}`, file: null, markdown: "", version: 0, saved: "", draft: "", saving: false });

export function App() {
  const [notes, setNotes] = useState<NoteInfo[]>([]);
  const [tabs, setTabs] = useState<Tab[]>(() => [newTab()]);
  const [activeId, setActiveId] = useState(() => tabs[0].id);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [toast, setToast] = useState<string | null>(null);
  const [notesDir, setNotesDir] = useState("");
  const [now, setNow] = useState(Date.now());
  const [zoom, setZoom] = useState(savedZoom);
  const [inkTool, setInkTool] = useState<InkTool | null>(null);
  const lastPen = useRef<InkTool>("pen");
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const searchInput = useRef<HTMLInputElement>(null);

  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeRef = useRef(activeId);
  activeRef.current = activeId;
  const timers = useRef(new Map<string, number>());
  const editors = useRef(new Map<string, Editor>());
  const fileInput = useRef<HTMLInputElement>(null);

  const patch = (id: string, change: Partial<Tab>) => setTabs((ts) => ts.map((t) => (t.id === id ? { ...t, ...change } : t)));
  const refresh = useCallback(() => api.list().then(setNotes).catch(() => {}), []);

  const save = useCallback(
    async (id: string) => {
      const tab = tabsRef.current.find((t) => t.id === id);
      if (!tab || tab.draft === tab.saved) return;
      const content = tab.draft;
      patch(id, { saving: true });
      let file = tab.file;
      if (!file) {
        if (!content.trim()) return patch(id, { saving: false });
        file = (await api.create(titleOf(content), content)).file;
      } else {
        // Rename only when the first line itself changed, so opening an old note never renames it.
        const title = titleOf(content);
        if (title && title !== titleOf(tab.saved)) file = (await api.rename(file, title)).file;
        await api.write(file, content);
      }
      tabsRef.current = tabsRef.current.map((t) => (t.id === id ? { ...t, file, saved: content } : t));
      patch(id, { file, saved: content, saving: false });
      refresh();
    },
    [refresh],
  );

  // One save at a time per tab; otherwise two quick saves of a new note would create two files.
  const queues = useRef(new Map<string, Promise<void>>());
  const persist = useCallback(
    (id: string) => {
      timers.current.delete(id);
      const next = (queues.current.get(id) ?? Promise.resolve()).then(() => save(id)).catch(() => patch(id, { saving: false }));
      queues.current.set(id, next);
      return next;
    },
    [save],
  );

  const flush = useCallback(
    async (id: string) => {
      const timer = timers.current.get(id);
      if (timer) window.clearTimeout(timer);
      await persist(id);
    },
    [persist],
  );

  const onChange = (id: string, markdown: string) => {
    tabsRef.current = tabsRef.current.map((t) => (t.id === id ? { ...t, draft: markdown } : t));
    patch(id, { draft: markdown });
    const old = timers.current.get(id);
    if (old) window.clearTimeout(old);
    timers.current.set(id, window.setTimeout(() => persist(id), SAVE_DELAY_MS));
  };

  const newNote = useCallback(() => {
    const active = tabsRef.current.find((t) => t.id === activeRef.current);
    if (active && !active.file && !active.draft.trim()) {
      const editor = editors.current.get(active.id);
      return editor && focusEditor(editor);
    }
    const tab = newTab();
    setTabs((ts) => [...ts, tab]);
    setActiveId(tab.id);
  }, []);

  const openNote = async (file: string, inNewTab: boolean) => {
    const open = tabsRef.current.find((t) => t.file === file);
    if (open) return setActiveId(open.id);
    const content = await api.read(file);
    const tab: Tab = { ...newTab(), file, markdown: content, saved: content, draft: content };
    const active = tabsRef.current.find((t) => t.id === activeRef.current);
    // A plain click reuses the current tab; Ctrl+click or middle click opens another one.
    if (!inNewTab && active) {
      await flush(active.id);
      setTabs((ts) => ts.map((t) => (t.id === active.id ? tab : t)));
    } else {
      setTabs((ts) => [...ts, tab]);
    }
    setActiveId(tab.id);
  };

  const closeTab = useCallback(
    async (id: string) => {
      await flush(id);
      editors.current.delete(id);
      const rest = tabsRef.current.filter((t) => t.id !== id);
      if (!rest.length) rest.push(newTab());
      setTabs(rest);
      if (activeRef.current === id) {
        const i = tabsRef.current.findIndex((t) => t.id === id);
        setActiveId(rest[Math.min(i, rest.length - 1)].id);
      }
    },
    [flush],
  );

  const trashActive = async () => {
    const tab = tabsRef.current.find((t) => t.id === activeRef.current);
    if (!tab?.file) return;
    const timer = timers.current.get(tab.id);
    if (timer) window.clearTimeout(timer);
    timers.current.delete(tab.id);
    await api.trash(tab.file);
    tabsRef.current = tabsRef.current.map((t) => (t.id === tab.id ? { ...t, draft: t.saved } : t));
    await closeTab(tab.id);
    setToast(`"${tab.file.replace(/\.md$/, "")}" está en la papelera`);
    refresh();
  };

  const inkRef = useRef(inkTool);
  inkRef.current = inkTool;

  const zoomRef = useRef(zoom);
  const zoomTo = useCallback((next: (z: number) => number) => {
    const z = next(zoomRef.current);
    if (z !== zoomRef.current) applyZoom(z);
    zoomRef.current = z;
    setZoom(z);
    setToast(`Zoom ${Math.round(z * 100)} %`);
  }, []);

  const cycleTab = (step: number) => {
    const ts = tabsRef.current;
    const i = ts.findIndex((t) => t.id === activeRef.current);
    setActiveId(ts[(i + step + ts.length) % ts.length].id);
  };

  useEffect(() => {
    api.config().then((c) => {
      setImageRoot(c.notesDir);
      setNotesDir(c.notesDir.replace(/^\/home\/[^/]+/, "~"));
    });
    refresh();
    const tick = window.setInterval(() => setNow(Date.now()), 30_000);
    const stopNew = onNewNote(newNote);
    const stopWatch = onNotesChanged(async (files) => {
      refresh();
      for (const tab of tabsRef.current) {
        if (!tab.file || !files.includes(tab.file) || tab.draft !== tab.saved) continue;
        const content = await api.read(tab.file).catch(() => null);
        // Our own writes come back here too; only a different content is an outside edit.
        if (content === null || content === tab.saved) continue;
        patch(tab.id, { markdown: content, saved: content, draft: content, version: tab.version + 1 });
      }
    });
    return () => {
      window.clearInterval(tick);
      stopNew();
      stopWatch();
    };
  }, [refresh, newNote]);

  const toggleInk = useCallback(() => setInkTool((t) => (t ? null : lastPen.current)), []);
  const pickInk = (t: InkTool) => {
    lastPen.current = t;
    setInkTool(t);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && inkRef.current) return setInkTool(null);
      if (!(e.ctrlKey || e.metaKey)) return;
      const key = e.key.toLowerCase();
      const handled = () => e.preventDefault();
      if (key === "n" || key === "t") (handled(), newNote());
      else if (key === "w") (handled(), closeTab(activeRef.current));
      else if (key === "\\") (handled(), setSidebarOpen((o) => !o));
      else if (key === "tab") (handled(), cycleTab(e.shiftKey ? -1 : 1));
      else if (key === "=" || key === "+") (handled(), zoomTo((z) => stepZoom(z, 1)));
      else if (key === "-") (handled(), zoomTo((z) => stepZoom(z, -1)));
      else if (key === "0") (handled(), zoomTo(() => 1));
      else if (key === "p") (handled(), printNote());
      else if (key === "d") (handled(), toggleInk());
      else if (key === "k") (handled(), searchInput.current?.select(), setSidebarOpen(true));
    };
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey) || !e.deltaY) return;
      e.preventDefault();
      zoomTo((z) => stepZoom(z, e.deltaY < 0 ? 1 : -1));
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("wheel", onWheel);
    };
  }, [newNote, closeTab, zoomTo, toggleInk]);

  useEffect(() => onNotify(setToast), []);

  useEffect(() => {
    if (!query.trim()) return setHits([]);
    let stale = false;
    const timer = window.setTimeout(() => api.search(query).then((h) => stale || setHits(h)).catch(() => {}), SEARCH_DELAY_MS);
    return () => {
      stale = true;
      window.clearTimeout(timer);
    };
  }, [query, notes]);

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 3500);
    return () => window.clearTimeout(t);
  }, [toast]);

  const active = tabs.find((t) => t.id === activeId) ?? tabs[0];
  const tabTitle = (t: Tab) => titleOf(t.draft) || (t.file ? t.file.replace(/\.md$/, "") : "Nota nueva");

  return (
    <div className={`app ${sidebarOpen ? "" : "no-sidebar"}`}>
      <aside className="sidebar" aria-label="Notas">
        <div className="sidebar__head" data-tauri-drag-region>
          <img src="/icon.png" alt="" className="logo" />
          BookNQuill
        </div>
        <div className="sidebar__actions">
          <button className="row" onClick={newNote} data-testid="new-note">
            <Icon name="plus" />
            <span className="grow">Nueva nota</span>
            <span className="kbd">Ctrl N</span>
          </button>
          <label className="search">
            <Icon name="search" />
            <input
              ref={searchInput}
              value={query}
              placeholder="Buscar"
              spellCheck={false}
              data-testid="search"
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => e.key === "Escape" && (setQuery(""), e.currentTarget.blur())}
            />
            {query ? (
              <button className="ibtn" title="Borrar búsqueda" onClick={() => (setQuery(""), searchInput.current?.focus())}>
                <Icon name="x" />
              </button>
            ) : (
              <span className="kbd">Ctrl K</span>
            )}
          </label>
        </div>
        <div className="sidebar__scroll">
          {query.trim() ? (
            <>
              <div className="section">{hits.length ? "Resultados" : "Sin resultados"}</div>
              {hits.map((h) => (
                <button
                  key={h.file}
                  className={`row hit-row ${active.file === h.file ? "is-on" : ""}`}
                  onClick={(e) => openNote(h.file, e.ctrlKey || e.metaKey)}
                  onAuxClick={(e) => e.button === 1 && openNote(h.file, true)}
                >
                  <span className="hit-row__top">
                    <span className="grow">{h.titleMatch ? <Marked h={h.titleMatch} /> : h.title}</span>
                    <span className="meta">{ago(h.modifiedMs, now)}</span>
                  </span>
                  {h.snippet && (
                    <span className="hit-row__snippet">
                      <Marked h={h.snippet} />
                    </span>
                  )}
                </button>
              ))}
            </>
          ) : (
            <>
              <div className="section">Recientes</div>
              {notes.map((n) => (
                <button
                  key={n.file}
                  className={`row note-row ${active.file === n.file ? "is-on" : ""}`}
                  title={n.preview}
                  onClick={(e) => openNote(n.file, e.ctrlKey || e.metaKey)}
                  onAuxClick={(e) => e.button === 1 && openNote(n.file, true)}
                >
                  <span className="grow">{n.title}</span>
                  <span className="meta">{ago(n.modifiedMs, now)}</span>
                </button>
              ))}
            </>
          )}
        </div>
      </aside>

      <section className="main">
        <header className="topbar" data-tauri-drag-region>
          <button className={`ibtn ${sidebarOpen ? "is-on" : ""}`} title="Barra lateral (Ctrl + \)" data-testid="toggle-sidebar" onClick={() => setSidebarOpen((o) => !o)}>
            <Icon name="sidebar" />
          </button>
          <nav className="tabs" role="tablist">
            {tabs.map((t) => (
              <div
                key={t.id}
                role="tab"
                aria-selected={t.id === activeId}
                className={`tab ${t.id === activeId ? "is-on" : ""}`}
                onClick={() => setActiveId(t.id)}
                onAuxClick={(e) => e.button === 1 && closeTab(t.id)}
              >
                <span className="tab__title">{tabTitle(t)}</span>
                <button className="tab__close" title="Cerrar (Ctrl + W)" onClick={(e) => (e.stopPropagation(), closeTab(t.id))}>
                  <Icon name="x" />
                </button>
              </div>
            ))}
            <button className="ibtn" title="Nueva pestaña (Ctrl + T)" onClick={newNote}>
              <Icon name="plus" />
            </button>
          </nav>
          <button className="ibtn" title="Insertar imagen" data-testid="insert-image" onClick={() => fileInput.current?.click()}>
            <Icon name="image" />
          </button>
          <button
            className="ibtn ibtn--text"
            title="Insertar fórmula ($ o Ctrl + M)"
            data-testid="insert-math"
            onClick={() => {
              const editor = editors.current.get(activeId);
              if (editor) (focusEditor(editor), editor.commands.insertMath());
            }}
          >
            ∑
          </button>
          <button className={`ibtn ${inkTool ? "is-on" : ""}`} title="Dibujar y marcar sobre la hoja (Ctrl + D)" data-testid="toggle-ink" onClick={toggleInk}>
            <Icon name="pen" />
          </button>
          <button className="ibtn" title="Exportar a PDF (Ctrl + P)" data-testid="print-note" onClick={printNote}>
            <Icon name="printer" />
          </button>
          <button className="ibtn" title="Mover a la papelera" data-testid="trash-note" disabled={!active.file} onClick={trashActive}>
            <Icon name="trash" />
          </button>
          <ThemePicker />
          <input
            ref={fileInput}
            type="file"
            accept="image/*"
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              const editor = editors.current.get(activeId) ?? null;
              if (file && editor) insertImage(editor.state.selection.from, file, editor);
              e.target.value = "";
            }}
          />
        </header>

        {inkTool && <InkBar tool={inkTool} onTool={pickInk} onDone={() => setInkTool(null)} />}
        <div className={`scroll ${inkTool ? `is-inking is-inking--${inkTool === "eraser" ? "eraser" : "pen"}` : ""}`}>
          {tabs.map((t) => (
            <EditorBoundary key={t.id} active={t.id === activeId}>
              <NoteEditor
                markdown={t.markdown}
                version={t.version}
                active={t.id === activeId}
                ink={inkTool}
                onChange={(md) => onChange(t.id, md)}
                onReady={(ed) => editors.current.set(t.id, ed)}
              />
            </EditorBoundary>
          ))}
        </div>

        <footer className="composer-wrap">
          <div className="composer">
            <span className="meta">{active.file ? `${notesDir}/${active.file}` : "Nota nueva"}</span>
            <span className="grow" />
            {zoom !== 1 && (
              <button className="zoom-chip" title="Restablecer zoom (Ctrl + 0)" data-testid="zoom-reset" onClick={() => zoomTo(() => 1)}>
                {Math.round(zoom * 100)} %
              </button>
            )}
            <span className="meta">{wordCount(active.draft)} palabras</span>
            <span className="meta" data-testid="save-state">· {active.saving || active.draft !== active.saved ? "Guardando…" : active.file ? "Guardado" : "Sin guardar"}</span>
          </div>
        </footer>
        {toast && <div className="toast">{toast}</div>}
      </section>
    </div>
  );
}

function Marked({ h }: { h: Highlight }) {
  return (
    <>
      {h.before}
      <mark>{h.hit}</mark>
      {h.after}
    </>
  );
}

function ago(ms: number, now: number): string {
  const s = Math.max(0, (now - ms) / 1000);
  if (s < 60) return "ahora";
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86400) return `${Math.floor(s / 3600)} h`;
  if (s < 604800) return `${Math.floor(s / 86400)} d`;
  if (s < 2629800) return `${Math.floor(s / 604800)} sem`;
  return new Date(ms).toLocaleDateString("es", { day: "numeric", month: "short" });
}
