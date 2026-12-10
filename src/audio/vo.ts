// Recorded voice-over: a baked manifest of per-character MP3 clips (see
// tools/bake-vo.mjs) keyed by voice id + normalized-line hash. The voice
// system asks voClip() first and only falls back to the procedural synth
// when a line has no recording (dynamic interpolated strings, future lines
// not yet baked, or a missing/failed manifest fetch — the game never
// depends on the recordings existing).

import { voKey } from './votext';

/** voice id -> line key -> duration in seconds. Files live at vo/<voice>/<key>.mp3.
 *  `_v` is the bake's version stamp — clip URLs carry it as a query so a
 *  rebake (same filenames, new takes) busts every stale browser/CDN cache. */
type VoManifest = Record<string, Record<string, number> | string> & { _v?: string };

let manifest: VoManifest | null = null;
let version = '';

export async function loadVoManifest(): Promise<void> {
  try {
    // no-cache: the manifest is tiny, and it's the one file that must be fresh
    const res = await fetch('vo/manifest.json', { cache: 'no-cache' });
    if (res.ok) {
      manifest = await res.json();
      version = typeof manifest?._v === 'string' ? manifest._v : '';
      void loadPacks();
    }
  } catch {
    manifest = null; // offline dev / stripped deploy: synth voices carry it
  }
}

// Packed voice-over (artifact builds): hosts that cap a site's file count get
// one vo/<voice>.mp3 per character, the clips laid end to end, plus
// vo/packs.json mapping line key -> [byte offset, length]. Each slice is the
// original clip file byte for byte. A pack loads on the voice's first line
// (that line falls back to the synth) and the rest stream in behind it.
type PackIndex = Record<string, Record<string, [number, number]>>;
let packs: PackIndex | null = null;
const packData = new Map<string, ArrayBuffer | Promise<void>>();
const clipUrls = new Map<string, string>();

async function loadPacks(): Promise<void> {
  try {
    const res = await fetch(`vo/packs.json${version ? `?v=${version}` : ''}`);
    if (!res.ok) return;
    packs = await res.json();
  } catch { return; }
  // warm every pack in the background, one at a time
  for (const v of Object.keys(packs ?? {})) await loadPack(v);
}

function loadPack(voiceId: string): Promise<void> {
  const have = packData.get(voiceId);
  if (have instanceof ArrayBuffer) return Promise.resolve();
  if (have) return have;
  const p = fetch(`vo/${voiceId}.mp3${version ? `?v=${version}` : ''}`)
    .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(String(r.status)))))
    .then((buf) => { packData.set(voiceId, buf); })
    .catch(() => { packData.delete(voiceId); });
  packData.set(voiceId, p);
  return p;
}

export function voClip(voiceId: string, text: string): { url: string; dur: number } | null {
  const m = manifest?.[voiceId];
  if (!m || typeof m === 'string') return null;
  const key = voKey(text);
  const dur = m[key];
  if (dur === undefined) return null;
  if (packs) {
    const at = packs[voiceId]?.[key];
    if (!at) return null;
    const id = voiceId + '/' + key;
    let url = clipUrls.get(id);
    if (!url) {
      const buf = packData.get(voiceId);
      if (!(buf instanceof ArrayBuffer)) { void loadPack(voiceId); return null; }
      url = URL.createObjectURL(new Blob([buf.slice(at[0], at[0] + at[1])], { type: 'audio/mpeg' }));
      clipUrls.set(id, url);
    }
    return { url, dur };
  }
  return { url: `vo/${voiceId}/${key}.mp3${version ? `?v=${version}` : ''}`, dur };
}

/** Debug: clips per voice, or null when no manifest loaded. */
export function voStats(): Record<string, number> | null {
  if (!manifest) return null;
  return Object.fromEntries(
    Object.entries(manifest).filter(([k, v]) => k !== '_v' && typeof v !== 'string')
      .map(([v, lines]) => [v, Object.keys(lines as Record<string, number>).length]),
  );
}
