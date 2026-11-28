/**
 * Saved viewer views: save the current camera, visibility, colours, sections and selection under a
 * name, open a view again, copy its `?view=<id>` link and delete it. The host stores the views
 * (`store`) and reads `?view=` on load (`activeId` / `onActiveChange`: the panel opens the view
 * with that id once the models are loaded). Esc closes the panel.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { ViewerEngine } from "../core/ViewerEngine.js";
import type { IssueViewpoint } from "../core/types.js";
import { withViewId } from "../core/view-link.js";
import { vt } from "../i18n.js";

export interface SavedView {
  id: string;
  name: string;
  viewpoint: IssueViewpoint;
}

export interface SavedViewsStore {
  list(): Promise<SavedView[]>;
  save(name: string, viewpoint: IssueViewpoint): Promise<SavedView>;
  remove(id: string): Promise<void>;
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function SavedViewsPanel({
  engine,
  loaded,
  store,
  activeId,
  onActiveChange,
  linkFor = (id) => withViewId(window.location.href, id),
  onClose,
}: {
  engine: ViewerEngine | null;
  /** True once the models of the view are loaded (a `?view=` link opens then). */
  loaded: boolean;
  store: SavedViewsStore;
  /** The id from `?view=`; opened once when the models are loaded. */
  activeId?: string | null;
  /** Called when a view is opened or saved (the host writes `?view=` to the URL) and with null when it is deleted. */
  onActiveChange?(id: string | null): void;
  linkFor?(id: string): string;
  onClose?(): void;
}) {
  const [views, setViews] = useState<SavedView[]>([]);
  const [ready, setReady] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const openedFromLink = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    store.list().then(
      (list) => {
        if (cancelled) return;
        setViews(list);
        setReady(true);
      },
      (e: Error) => {
        if (cancelled) return;
        setError(vt("views.loadFailed", { detail: e.message }));
        setReady(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [store]);

  const open = useCallback(
    async (view: SavedView, fromLink = false) => {
      if (!engine) return;
      try {
        await engine.applyViewpoint(view.viewpoint);
        if (!fromLink) onActiveChange?.(view.id);
        setError(null);
      } catch (e) {
        setError((e as Error).message);
      }
    },
    [engine, onActiveChange],
  );

  // A `?view=` link: open the view once the models are there.
  useEffect(() => {
    if (!activeId || !ready || !loaded || !engine || openedFromLink.current === activeId) return;
    openedFromLink.current = activeId;
    const view = views.find((v) => v.id === activeId);
    if (view) void open(view, true);
    else setError(vt("views.notFound"));
  }, [activeId, ready, loaded, engine, views, open]);

  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(null), 1500);
    return () => clearTimeout(t);
  }, [copied]);

  const save = async () => {
    const title = name.trim();
    if (!engine || !title || busy) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await store.save(title, await engine.viewpoint());
      setViews((cur) => [...cur, saved]);
      setName("");
      openedFromLink.current = saved.id;
      onActiveChange?.(saved.id);
    } catch (e) {
      setError(vt("views.saveFailed", { detail: (e as Error).message }));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (view: SavedView) => {
    try {
      await store.remove(view.id);
      setViews((cur) => cur.filter((v) => v.id !== view.id));
      if (activeId === view.id) onActiveChange?.(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const copy = async (view: SavedView) => {
    if (await copyText(linkFor(view.id))) setCopied(view.id);
  };

  return (
    <section
      className="vt-panel vt-views"
      aria-label={vt("views.title")}
      onKeyDown={(e) => {
        if (e.key === "Escape" && onClose) {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="vt-panel-head">
        <strong>{vt("views.title")}</strong>
        <span style={{ flex: 1 }} />
        {onClose && (
          <button type="button" className="ghost small" aria-label={vt("close")} title={vt("close")} onClick={onClose}>
            ✕
          </button>
        )}
      </div>
      <div className="vt-search-actions">
        <input
          type="text"
          placeholder={vt("views.name")}
          aria-label={vt("views.name")}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && void save()}
        />
        <button type="button" className="small" disabled={!engine || !name.trim() || busy} onClick={() => void save()}>
          {vt("views.save")}
        </button>
      </div>
      {error && <p className="error small" role="alert">{error}</p>}
      {ready && views.length === 0 && !error && <p className="muted small">{vt("views.empty")}</p>}
      <ul className="vt-search-list">
        {views.map((v) => (
          <li key={v.id} className={`vt-search-set${activeId === v.id ? " active" : ""}`}>
            <button type="button" aria-label={vt("views.apply", { name: v.name })} aria-current={activeId === v.id ? "true" : undefined} onClick={() => void open(v)}>
              <span>{v.name}</span>
            </button>
            <button type="button" className="ghost small" aria-label={vt("views.copyLink", { name: v.name })} title={vt("views.copyLink", { name: v.name })} onClick={() => void copy(v)}>
              {copied === v.id ? "✓" : "🔗"}
            </button>
            <button type="button" className="ghost small" aria-label={vt("views.delete", { name: v.name })} title={vt("views.delete", { name: v.name })} onClick={() => void remove(v)}>
              ✕
            </button>
          </li>
        ))}
      </ul>
      {copied && <p className="muted small" role="status">{vt("views.linkCopied")}</p>}
    </section>
  );
}
