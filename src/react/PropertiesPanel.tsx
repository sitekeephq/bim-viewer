/**
 * Properties of the selected model element (right panel): IFC class and storey at the top, then the
 * attribute and property set groups. Every value can be copied.
 */
import { useEffect, useState } from "react";
import type { SelectedItem } from "../core/ViewerEngine.js";
import { approxReasonLabel, vt } from "../i18n.js";

/** Generic fallback; hosts can inject localized IFC labels. */
export function defaultClassLabel(category: string): string {
  const label = category
    .replace(/(standardcase|elementedcase)$/i, "")
    .replace(/^ifc/i, "");
  return label ? label.charAt(0).toUpperCase() + label.slice(1).toLowerCase() : category;
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Insecure origin (http on the LAN): fall back to a hidden text area.
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}

export function PropertiesPanel({
  selected,
  onClose,
  onFocus,
  classLabel = defaultClassLabel,
}: {
  selected: SelectedItem;
  onClose(): void;
  /** "Seçime odaklan" button (e.g. `engine.focusSelection()`); hidden when not given. */
  onFocus?(): void;
  classLabel?: (category: string) => string;
}) {
  const [copied, setCopied] = useState<string | null>(null);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(null), 1500);
    return () => clearTimeout(t);
  }, [copied]);

  const copy = (key: string, text: string) => {
    void copyText(text).then((ok) => ok && setCopied(key));
  };
  const copyButton = (id: string, text: string, what: string) => (
    <button type="button" className="ghost small vt-copy" title={vt("props.copy", { what })} aria-label={vt("props.copy", { what })} onClick={() => copy(id, text)}>
      {copied === id ? "✓" : "⧉"}
    </button>
  );

  return (
    <>
      <div className="row">
        <h3 style={{ margin: 0 }}>{selected.name ?? (selected.category ? classLabel(selected.category) : vt("props.element"))}</h3>
        <div className="spacer" />
        {onFocus && (
          <button type="button" className="ghost small" title={vt("props.focus")} aria-label={vt("props.focus")} onClick={onFocus}>
            ◎
          </button>
        )}
        <button className="ghost small" aria-label={vt("props.clearSelection")} onClick={onClose}>
          ✕
        </button>
      </div>
      <dl className="vt-props-head">
        {selected.category && (
          <div>
            <dt>{vt("props.ifcClass")}</dt>
            <dd>
              {classLabel(selected.category)} <span className="muted mono small">{selected.category}</span>
            </dd>
          </div>
        )}
        <div>
          <dt>{vt("props.storey")}</dt>
          <dd>{selected.storey ?? <span className="muted">—</span>}</dd>
        </div>
        {selected.approximate && (
          <div data-testid="props-approximate">
            <dt>{vt("props.geometry")}</dt>
            <dd className="vt-props-approx" title={vt("approx.hint")}>
              <span className="vt-approx-swatch" aria-hidden="true" /> {vt("props.geometryApprox", { reason: approxReasonLabel(selected.approximate) })}
            </dd>
          </div>
        )}
        {selected.globalId && (
          <div>
            <dt>GlobalId</dt>
            <dd className="mono small">
              {selected.globalId} {copyButton("gid", selected.globalId, vt("props.globalId"))}
            </dd>
          </div>
        )}
      </dl>
      {copied && (
        <div className="muted small" role="status">
          {vt("props.copied")}
        </div>
      )}
      {selected.groups.map((g, gi) => (
        <div key={`${g.name}-${gi}`} className="props-group">
          <h4>{g.name}</h4>
          <table className="props-table">
            <tbody>
              {g.rows.map(([k, v], i) => (
                <tr key={`${k}-${i}`}>
                  <td>{k}</td>
                  <td className="vt-prop-value">
                    <span>{v}</span>
                    {copyButton(`${gi}-${i}`, v, vt("props.value"))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
    </>
  );
}
