import { sha256 } from "@noble/hashes/sha2.js";
import { hex } from "@scure/base";

/** The token's art, fetched from its tokenURI. Every signer fetches it independently and compares bytes before signing. */
export type Art = { contentType: string; body: Uint8Array; sha256: string };

function resolve(uri: string, ipfsGateway: string) {
  if (uri.startsWith("ipfs://")) return ipfsGateway.replace(/\/?$/, "/") + uri.slice(7).replace(/^ipfs\//, "");
  if (uri.startsWith("ar://")) return "https://arweave.net/" + uri.slice(5);
  return uri;
}

function parseDataUri(uri: string) {
  const m = uri.match(/^data:([^;,]*)(;base64)?,(.*)$/s);
  if (!m) throw new Error("bad data: URI");
  const body = m[2] ? Uint8Array.from(Buffer.from(m[3], "base64")) : new TextEncoder().encode(decodeURIComponent(m[3]));
  return { contentType: (m[1] || "text/plain").toLowerCase(), body };
}

async function fetchBytes(uri: string, ipfsGateway: string, max: number) {
  if (uri.startsWith("data:")) return parseDataUri(uri);
  const u = resolve(uri, ipfsGateway);
  if (!/^https:\/\//.test(u) && !/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(u)) throw new Error(`refusing non-https art URL ${u}`);
  const r = await fetch(u, { redirect: "follow" });
  if (!r.ok) throw new Error(`art fetch ${r.status} ${u}`);
  const len = Number(r.headers.get("content-length") ?? 0);
  if (len > max) throw new Error(`art too large (${len} > ${max} bytes)`);
  const body = new Uint8Array(await r.arrayBuffer());
  return { contentType: (r.headers.get("content-type") ?? "application/octet-stream").split(";")[0].trim().toLowerCase(), body };
}

export async function tokenArt(tokenUri: string, opts: { ipfsGateway: string; maxBytes: number }): Promise<Art> {
  const meta = await fetchBytes(tokenUri, opts.ipfsGateway, 1_000_000);
  let art = meta;
  if (/json/.test(meta.contentType) || meta.body[0] === 0x7b) {
    const j = JSON.parse(new TextDecoder().decode(meta.body));
    const img = j.image || j.image_url || j.animation_url;
    if (!img) throw new Error("metadata has no image");
    art = await fetchBytes(String(img), opts.ipfsGateway, opts.maxBytes);
  }
  if (art.body.length > opts.maxBytes) throw new Error(`art too large (${art.body.length} > ${opts.maxBytes} bytes)`);
  if (!/^(image|text|video|audio|model)\//.test(art.contentType) && art.contentType !== "application/json")
    throw new Error(`unsupported content type ${art.contentType}`);
  return { ...art, sha256: hex.encode(sha256(art.body)) };
}
