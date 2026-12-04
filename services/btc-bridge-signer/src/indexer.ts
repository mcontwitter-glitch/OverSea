/** Client for this signer's OWN `ord` indexer (ord server JSON API). Never shared between signers. */
export class Ord {
  constructor(private base: string) {}
  private async get(path: string) {
    const r = await fetch(`${this.base.replace(/\/$/, "")}${path}`, { headers: { accept: "application/json" } });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`ord ${path}: HTTP ${r.status}`);
    return r.json() as Promise<any>;
  }
  async height(): Promise<number> { return Number(await (await fetch(`${this.base.replace(/\/$/, "")}/blockcount`)).text()); }
  /** Inscriptions in `txid:vout`; throws if ord has not indexed it yet. */
  async inscriptionsAt(txid: string, vout: number): Promise<string[]> {
    const o = await this.get(`/output/${txid}:${vout}`);
    if (!o) throw new Error(`ord: output ${txid}:${vout} unknown`);
    if (o.indexed === false) throw new Error(`ord: output ${txid}:${vout} not indexed yet`);
    return o.inscriptions ?? [];
  }
  /** Current satpoint "<txid>:<vout>:<offset>" of an inscription. */
  async satpoint(id: string): Promise<string | null> { const i = await this.get(`/inscription/${id}`); return i?.satpoint ?? null; }
  async waitHeight(h: number, ms = 30_000) {
    const end = Date.now() + ms;
    while (Date.now() < end) { if ((await this.height().catch(() => -1)) >= h) return; await new Promise((r) => setTimeout(r, 300)); }
    throw new Error(`ord did not reach height ${h}`);
  }
}
