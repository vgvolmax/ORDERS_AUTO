export const blockBytes = 36 * 1024;

// The released reader concatenates gzip blocks before parsing JSON. Reuse whole
// old blocks wherever their bytes occur and encode only the gaps between them.
export type Block = { id: string; bytes: Uint8Array };
export function* workspacePieces(bytes: Uint8Array, candidates: Iterable<Block>) {
  const index = new Map<number, Block[]>();
  const signature = (data: Uint8Array, at: number) =>
    ((data[at]! * 256 + data[at + 1]!) * 256 + data[at + 8]!) * 256 + data[at + 15]!;
  for (const block of candidates) {
    if (block.bytes.length < blockBytes / 2) continue;
    const hash = signature(block.bytes, 0);
    const group = index.get(hash) ?? [];
    group.push(block);
    index.set(hash, group);
  }
  let gap = 0;
  if (index.size) {
    for (let at = 0; at + blockBytes / 2 <= bytes.length;) {
      const match = index.get(signature(bytes, at))?.find(({ bytes: old }) => {
        if (at + old.length > bytes.length || bytes[at + old.length - 1] !== old[old.length - 1])
          return false;
        for (let i = 0; i < old.length; i++) if (bytes[at + i] !== old[i]) return false;
        return true;
      });
      if (!match) { at++; continue; }
      if (gap < at) yield bytes.subarray(gap, at);
      yield match.id;
      at += match.bytes.length;
      gap = at;
    }
  }
  if (gap < bytes.length) yield bytes.subarray(gap);
}

// Gzip ISIZE records the byte length of each independently compressed block.
export function rawLength(payload: string) {
  const trailer = atob(payload.slice(-8));
  const i = trailer.length - 4;
  return trailer.charCodeAt(i) + trailer.charCodeAt(i + 1) * 256 +
    trailer.charCodeAt(i + 2) * 65536 + trailer.charCodeAt(i + 3) * 16777216;
}
