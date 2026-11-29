/**
 * Viewer search: element search by Name, Tag or GlobalId; a property filter ("Pset.Property = value",
 * also != ~ > <) whose matches can be selected, isolated or coloured; and selection sets (named
 * lists of GlobalIds). Sets are kept by the host through `sets` / `onSaveSet` / `onDeleteSet`
 * (`useLocalSelectionSets` is a browser-storage default). Esc closes the panel.
 */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { ViewerEngine } from "../core/ViewerEngine.js";
import {
  filterRecords,
  parseFilter,
  propertyNames,
  searchRecords,
  toGroups,
  type ElementRecord,
} from "../core/element-index.js";
import { vt } from "../i18n.js";
import { defaultClassLabel } from "./PropertiesPanel.js";

export interface SelectionSet {
  id: string;
  name: string;
  guids: string[];
}

const RESULT_LIMIT = 500;
const SHOWN_LIMIT = 100;

/** Selection sets in localStorage (per key); a host with a project store passes its own instead. */
export function useLocalSelectionSets(storageKey: string) {
  const read = (): SelectionSet[] => {
    try {
      const raw = JSON.parse(localStorage.getItem(storageKey) ?? "[]") as SelectionSet[];
      return Array.isArray(raw) ? raw : [];
    } catch {
      return [];
    }
  };
  const [sets, setSets] = useState<SelectionSet[]>(read);
  const write = (next: SelectionSet[]) => {
    setSets(next);
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      /* storage blocked: the sets live for this session */
    }
  };
  return {
    sets,
    onSaveSet: (name: string, guids: string[]) => write([...sets, { id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, name, guids }]),
    onDeleteSet: (id: string) => write(sets.filter((s) => s.id !== id)),
  };
}

export function ViewerSearchPanel({
  engine,
  loadedIds,
  classLabel = defaultClassLabel,
  sets,
  onSaveSet,
  onDeleteSet,
  onClose,
}: {
  engine: ViewerEngine | null;
  loadedIds: readonly string[];
  classLabel?: (category: string) => string;
  sets?: readonly SelectionSet[];
  onSaveSet?(name: string, guids: string[]): void | Promise<void>;
  onDeleteSet?(id: string): void | Promise<void>;
  onClose?(): void;
}) {
  const listId = `vt-props-${useId().replace(/:/g, "")}`;
  const [records, setRecords] = useState<ElementRecord[]>([]);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [filterText, setFilterText] = useState("");
  const [filterError, setFilterError] = useState(false);
  const [applied, setApplied] = useState<ElementRecord[] | null>(null);
  const [setName, setSetName] = useState("");
  const [hint, setHint] = useState<string | null>(null);
  const loadedKey = loadedIds.join("|");
  const touched = useRef(false);

  useEffect(() => {
    if (!engine || !loadedIds.length) {
      setRecords([]);
      return;
    }
    const signal = { aborted: false };
    setError(null);
    setProgress(0);
    engine
      .elementIndex({ modelIds: [...loadedIds], signal, onProgress: (d, t) => !signal.aborted && setProgress(t ? Math.round((d / t) * 100) : 100) })
      .then((recs) => {
        if (signal.aborted) return;
        setRecords(recs);
        setProgress(null);
      })
      .catch((e: Error) => {
        if (signal.aborted) return;
        setError(vt("search.error", { detail: e.message }));
        setProgress(null);
      });
    return () => {
      signal.aborted = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, loadedKey]);

  const found = useMemo(() => searchRecords(records, text, RESULT_LIMIT), [records, text]);
  const results = applied ?? found;
  const names = useMemo(() => propertyNames(records), [records]);
  const searching = applied !== null || text.trim() !== "";

  const fail = (e: Error) => setError(vt("search.error", { detail: e.message }));

  const applyFilter = (mode: "select" | "isolate" | "color") => {
    const f = parseFilter(filterText);
    setFilterError(!f);
    if (!f) return;
    const hits = filterRecords(records, f);
    setApplied(hits);
    touched.current = true;
    const groups = toGroups(hits);
    const run = mode === "select" ? engine?.selectItems(groups, true) : engine?.showItems(groups, { mode, zoom: true });
    run?.catch(fail);
  };

  const clear = () => {
    setApplied(null);
    setFilterText("");
    setFilterError(false);
    if (touched.current) engine?.clearItems(true).catch(fail);
    touched.current = false;
  };

  const act = (mode: "select" | "isolate" | "color") => {
    const groups = toGroups(results);
    touched.current = true;
    const run = mode === "select" ? engine?.selectItems(groups, true) : engine?.showItems(groups, { mode, zoom: true });
    run?.catch(fail);
  };

  const saveSet = async () => {
    const name = setName.trim();
    if (!engine || !onSaveSet || !name) return;
    try {
      const sel = await engine.selectedGuids();
      const guids = sel.flatMap((s) => s.guids);
      if (!guids.length) return setHint(vt("search.noSelection"));
      await onSaveSet(name, guids);
      setSetName("");
      setHint(null);
    } catch (e) {
      fail(e as Error);
    }
  };

  return (
    <section
      className="vt-panel vt-search"
      aria-label={vt("search.title")}
      onKeyDown={(e) => {
        if (e.key === "Escape" && onClose) {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="vt-panel-head">
        <strong>{vt("search.title")}</strong>
        <span style={{ flex: 1 }} />
        {onClose && (
          <button type="button" className="ghost small" aria-label={vt("close")} title={vt("close")} onClick={onClose}>
            ✕
          </button>
        )}
      </div>
      <input
        type="search"
        placeholder={vt("search.placeholder")}
        aria-label={vt("search.label")}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setApplied(null);
        }}
      />
      <details className="vt-search-filter" open={filterText !== ""}>
        <summary>{vt("search.filter")}</summary>
        <input
          type="text"
          list={listId}
          placeholder={vt("search.filterPlaceholder")}
          aria-label={vt("search.filter")}
          aria-invalid={filterError}
          value={filterText}
          onChange={(e) => {
            setFilterText(e.target.value);
            setFilterError(false);
          }}
          onKeyDown={(e) => e.key === "Enter" && applyFilter("select")}
        />
        <datalist id={listId}>
          {names.map((n) => (
            <option key={n.name} value={`${n.name} = `} />
          ))}
        </datalist>
        <p className={filterError ? "error small" : "muted small"} role={filterError ? "alert" : undefined}>
          {filterError ? vt("search.filterInvalid") : vt("search.filterHint")}
        </p>
        <div className="vt-search-actions">
          <button type="button" className="small" onClick={() => applyFilter("select")}>{vt("search.select")}</button>
          <button type="button" className="small" onClick={() => applyFilter("isolate")}>{vt("search.isolate")}</button>
          <button type="button" className="small" onClick={() => applyFilter("color")}>{vt("search.color")}</button>
        </div>
      </details>
      {progress !== null && <p className="muted small" role="status">{vt("search.reading", { pct: progress })}</p>}
      {error && <p className="error small" role="alert">{error}</p>}
      {searching && progress === null && (
        <>
          <div className="vt-search-actions">
            <span className="muted small" role="status">{vt("search.results", { n: results.length })}</span>
            <span style={{ flex: 1 }} />
            {results.length > 0 && (
              <>
                <button type="button" className="small" onClick={() => act("select")}>{vt("search.select")}</button>
                <button type="button" className="small" onClick={() => act("isolate")}>{vt("search.isolate")}</button>
                <button type="button" className="small" onClick={() => act("color")}>{vt("search.color")}</button>
              </>
            )}
            <button type="button" className="small ghost" onClick={clear}>{vt("search.clear")}</button>
          </div>
          {results.length === 0 ? (
            <p className="muted small">{vt("search.noResults")}</p>
          ) : (
            <ul className="vt-search-list">
              {results.slice(0, SHOWN_LIMIT).map((r) => (
                <li key={`${r.modelId}:${r.localId}`}>
                  <button
                    type="button"
                    onClick={() => engine?.selectItems([{ modelId: r.modelId, ids: [r.localId] }], true).catch(fail)}
                  >
                    <span>{r.name ?? r.tag ?? r.guid ?? r.localId}</span>
                    <span className="muted small">
                      {classLabel(r.category)}
                      {r.storey ? ` · ${r.storey}` : ""}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {results.length > SHOWN_LIMIT && <p className="muted small">{vt("search.truncated", { n: SHOWN_LIMIT })}</p>}
        </>
      )}
      {sets && onSaveSet && (
        <div className="vt-search-sets">
          <strong className="small">{vt("search.sets")}</strong>
          <div className="vt-search-actions">
            <input
              type="text"
              placeholder={vt("search.setName")}
              aria-label={vt("search.setName")}
              value={setName}
              onChange={(e) => setSetName(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && void saveSet()}
            />
            <button type="button" className="small" disabled={!setName.trim()} onClick={() => void saveSet()}>
              {vt("search.saveSet")}
            </button>
          </div>
          {hint && <p className="muted small" role="status">{hint}</p>}
          {sets.length === 0 ? (
            <p className="muted small">{vt("search.setsEmpty")}</p>
          ) : (
            <ul className="vt-search-list">
              {sets.map((s) => (
                <li key={s.id} className="vt-search-set">
                  <button type="button" aria-label={vt("search.useSet", { name: s.name })} onClick={() => engine?.selectGuids(s.guids, true).catch(fail)}>
                    <span>{s.name}</span>
                    <span className="muted small">{vt("search.results", { n: s.guids.length })}</span>
                  </button>
                  {onDeleteSet && (
                    <button type="button" className="ghost small" aria-label={vt("search.deleteSet", { name: s.name })} onClick={() => void onDeleteSet(s.id)}>
                      ✕
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
