/** `?view=<id>` links of saved viewer views. */

export const VIEW_PARAM = "view";

/** The saved view id in a URL or query string ("?view=abc"), or null. */
export function viewIdFromUrl(urlOrSearch: string): string | null {
  const q = urlOrSearch.includes("?") ? urlOrSearch.slice(urlOrSearch.indexOf("?")) : urlOrSearch;
  const id = new URLSearchParams(q.split("#")[0]).get(VIEW_PARAM);
  return id && id.trim() ? id : null;
}

/** The same URL (absolute, path or "?query") with `?view=<id>` set, or removed for null; the rest stays. */
export function withViewId(href: string, id: string | null): string {
  const hashAt = href.indexOf("#");
  const hash = hashAt >= 0 ? href.slice(hashAt) : "";
  const base = hashAt >= 0 ? href.slice(0, hashAt) : href;
  const qAt = base.indexOf("?");
  const path = qAt >= 0 ? base.slice(0, qAt) : base;
  const params = new URLSearchParams(qAt >= 0 ? base.slice(qAt + 1) : "");
  if (id) params.set(VIEW_PARAM, id);
  else params.delete(VIEW_PARAM);
  const query = params.toString();
  return `${path}${query ? `?${query}` : ""}${hash}`;
}
