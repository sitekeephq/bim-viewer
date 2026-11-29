/**
 * Model tree: storey > IFC class > type, with a visibility checkbox per node (tri-state) and a
 * focus button that zooms the camera to the node. Reads the element index of the engine once
 * (a progress line shows while it is read). Keyboard: Tab to the rows, ArrowRight / ArrowLeft
 * open and close a node, Enter zooms, Space toggles visibility, Esc closes the panel.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { ViewerEngine } from "../core/ViewerEngine.js";
import { buildModelTree, filterTree, type ElementRecord, type TreeNode } from "../core/element-index.js";
import { vt } from "../i18n.js";
import { defaultClassLabel } from "./PropertiesPanel.js";

type Hidden = Map<string, Set<number>>;

export function nodeLabel(node: TreeNode, classLabel: (category: string) => string): string {
  if (node.kind === "storey") return node.label || vt("tree.noStorey");
  if (node.kind === "class") return classLabel(node.label);
  return node.label || vt("tree.noType");
}

/** 0 = all visible, 1 = all hidden, 0.5 = some hidden. */
export function hiddenState(node: TreeNode, hidden: Hidden): 0 | 0.5 | 1 {
  let hiddenCount = 0;
  for (const g of node.ids) {
    const set = hidden.get(g.modelId);
    if (!set) continue;
    for (const id of g.ids) if (set.has(id)) hiddenCount++;
  }
  return hiddenCount === 0 ? 0 : hiddenCount === node.count ? 1 : 0.5;
}

export function ModelTreePanel({
  engine,
  loadedIds,
  classLabel = defaultClassLabel,
  onClose,
}: {
  engine: ViewerEngine | null;
  /** Ids of the loaded models; the tree is read again when they change. */
  loadedIds: readonly string[];
  classLabel?: (category: string) => string;
  onClose?(): void;
}) {
  const [records, setRecords] = useState<ElementRecord[] | null>(null);
  const [order, setOrder] = useState<string[]>([]);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [hidden, setHidden] = useState<Hidden>(new Map());
  const [filter, setFilter] = useState("");
  const loadedKey = loadedIds.join("|");

  useEffect(() => {
    if (!engine || !loadedIds.length) {
      setRecords([]);
      return;
    }
    const signal = { aborted: false };
    setError(null);
    setProgress(0);
    setHidden(new Map());
    Promise.all([
      engine.elementIndex({ modelIds: [...loadedIds], signal, onProgress: (d, t) => !signal.aborted && setProgress(t ? Math.round((d / t) * 100) : 100) }),
      engine.storeyOrder().catch(() => [] as string[]),
    ])
      .then(([recs, storeys]) => {
        if (signal.aborted) return;
        setRecords(recs);
        setOrder(storeys);
        setProgress(null);
      })
      .catch((e: Error) => {
        if (signal.aborted) return;
        setError(vt("tree.error", { detail: e.message }));
        setProgress(null);
      });
    return () => {
      signal.aborted = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, loadedKey]);

  const tree = useMemo(() => buildModelTree(records ?? [], order), [records, order]);
  const shown = useMemo(() => filterTree(tree, filter, (n) => nodeLabel(n, classLabel)), [tree, filter, classLabel]);
  const filtering = filter.trim() !== "";

  const toggleOpen = (key: string) =>
    setExpanded((cur) => {
      const next = new Set(cur);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  const setVisible = (node: TreeNode, visible: boolean) => {
    if (!engine) return;
    setHidden((cur) => {
      const next: Hidden = new Map([...cur].map(([k, v]) => [k, new Set(v)]));
      for (const g of node.ids) {
        const set = next.get(g.modelId) ?? new Set<number>();
        for (const id of g.ids) visible ? set.delete(id) : set.add(id);
        next.set(g.modelId, set);
      }
      return next;
    });
    engine.setItemsVisible(node.ids, visible).catch((e: Error) => setError(vt("tree.error", { detail: e.message })));
  };

  const focus = (node: TreeNode) => {
    engine?.focusItems(node.ids).catch((e: Error) => setError(vt("tree.error", { detail: e.message })));
  };

  const showAll = () => {
    setHidden(new Map());
    engine?.clearItems(true).catch((e: Error) => setError(vt("tree.error", { detail: e.message })));
  };

  const anyHidden = [...hidden.values()].some((s) => s.size > 0);

  const row = (node: TreeNode, depth: number) => {
    const label = nodeLabel(node, classLabel);
    const hasKids = node.children.length > 0;
    const open = hasKids && (filtering || expanded.has(node.key));
    const state = hiddenState(node, hidden);
    const onKey = (e: KeyboardEvent) => {
      if (e.target !== e.currentTarget) return;
      if (e.key === "ArrowRight" && hasKids && !open) toggleOpen(node.key);
      else if (e.key === "ArrowLeft" && open && !filtering) toggleOpen(node.key);
      else if (e.key === "Enter") focus(node);
      else if (e.key === " ") setVisible(node, state === 1);
      else return;
      e.preventDefault();
    };
    return (
      <li key={node.key} role="none">
        <div
          className={`vt-tree-row${state === 1 ? " is-hidden" : ""}`}
          role="treeitem"
          aria-level={depth + 1}
          aria-expanded={hasKids ? open : undefined}
          aria-selected={false}
          tabIndex={0}
          style={{ paddingInlineStart: depth * 14 }}
          onKeyDown={onKey}
        >
          {hasKids ? (
            <button
              type="button"
              tabIndex={-1}
              className="ghost small vt-tree-caret"
              aria-label={vt(open ? "tree.collapse" : "tree.expand", { name: label })}
              onClick={() => toggleOpen(node.key)}
            >
              {open ? "▾" : "▸"}
            </button>
          ) : (
            <span className="vt-tree-caret" aria-hidden="true" />
          )}
          <input
            type="checkbox"
            tabIndex={-1}
            aria-label={vt("tree.visible", { name: label })}
            checked={state === 0}
            ref={(el) => {
              if (el) el.indeterminate = state === 0.5;
            }}
            onChange={() => setVisible(node, state === 1)}
          />
          <button type="button" tabIndex={-1} className="vt-tree-label" title={vt("tree.focus", { name: label })} aria-label={vt("tree.focus", { name: label })} onClick={() => focus(node)}>
            {label}
          </button>
          <span className="muted small vt-tree-count">{node.count}</span>
        </div>
        {open && (
          <ul role="group" className="vt-tree-list">
            {node.children.map((c) => row(c, depth + 1))}
          </ul>
        )}
      </li>
    );
  };

  return (
    <section
      className="vt-panel vt-tree"
      aria-label={vt("tree.title")}
      onKeyDown={(e) => {
        if (e.key === "Escape" && onClose) {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="vt-panel-head">
        <strong>{vt("tree.title")}</strong>
        <span style={{ flex: 1 }} />
        {anyHidden && (
          <button type="button" className="ghost small" onClick={showAll}>
            {vt("tree.showAll")}
          </button>
        )}
        {onClose && (
          <button type="button" className="ghost small" aria-label={vt("close")} title={vt("close")} onClick={onClose}>
            ✕
          </button>
        )}
      </div>
      <input
        type="search"
        className="vt-tree-filter"
        placeholder={vt("tree.filter")}
        aria-label={vt("tree.filter")}
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
      />
      {progress !== null && <p className="muted small" role="status">{vt("tree.loading", { pct: progress })}</p>}
      {error && <p className="error small" role="alert">{error}</p>}
      {progress === null && !error && shown.length === 0 && <p className="muted small">{vt("tree.empty")}</p>}
      <ul role="tree" aria-label={vt("tree.title")} className="vt-tree-list vt-tree-root">
        {shown.map((n) => row(n, 0))}
      </ul>
    </section>
  );
}
