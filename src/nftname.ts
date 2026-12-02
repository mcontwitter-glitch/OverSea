// When metadata names are reused (e.g. many Winnie tokens all named "Winnie-the-Pooh #14"),
// also show the on-chain token id. Leave names that already end in that same number alone
// (Claymons #123, Island #5, LIL FOOT #3751).

const esc = (s: any) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

/** Decimal token id, or null for non-numeric ids (e.g. some Solana addresses). */
export function parseTokenId(id: number | string | null | undefined): bigint | null {
  if (id == null || id === '') return null;
  const s = String(id).trim();
  if (!/^\d+$/.test(s)) return null;
  try { return BigInt(s); } catch { return null; }
}

/** True when `name` already ends with this token id (#123, "No. 123", or a bare trailing number). */
export function nameEndsWithId(name: string | null | undefined, id: number | string): boolean {
  const tid = parseTokenId(id);
  if (tid == null || name == null) return false;
  const m = String(name).trim().match(/(?:#|№|n[oº°]\.?\s*)?(\d+)\s*$/i);
  if (!m) return false;
  try { return BigInt(m[1]) === tid; } catch { return false; }
}

/** Plain-text label: "Winnie-the-Pooh #14 · Token 529", or the name unchanged when it already ends with the id. */
export function nftTitle(name: string | null | undefined, id: number | string): string {
  const n = (name && String(name).trim()) || (parseTokenId(id) != null ? `#${id}` : '');
  if (!n) return '';
  return nameEndsWithId(n, id) ? n : `${n} · Token ${id}`;
}

/** HTML for a card or heading. The token id is marked with .nfttid so CSS can wrap it on a narrow line. */
export function nftNameHtml(name: string | null | undefined, id: number | string): string {
  const n = (name && String(name).trim()) || (parseTokenId(id) != null ? `#${id}` : '');
  if (!n) return '';
  if (nameEndsWithId(n, id)) return esc(n);
  return `${esc(n)}<span class="nfttid">Token ${esc(String(id))}</span>`;
}
