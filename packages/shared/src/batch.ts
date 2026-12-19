// The answer of GET /mounts/{id}/blobs (docs/design/api.md, Many files in one
// request): 4 bytes with the length of a JSON header, the header, and then the
// bytes of each file in the sequence of the header. There is no base64.

export interface BatchFile {
  sha: string;
  bytes: Uint8Array;
}

interface BatchHeader {
  files: { sha: string; size: number }[];
}

export function encodeBlobBatch(files: readonly BatchFile[]): Uint8Array<ArrayBuffer> {
  const header: BatchHeader = { files: files.map((f) => ({ sha: f.sha, size: f.bytes.byteLength })) };
  const json = new TextEncoder().encode(JSON.stringify(header));
  const total = 4 + json.byteLength + files.reduce((n, f) => n + f.bytes.byteLength, 0);
  const out = new Uint8Array(total);
  new DataView(out.buffer).setUint32(0, json.byteLength);
  out.set(json, 4);
  let at = 4 + json.byteLength;
  for (const f of files) {
    out.set(f.bytes, at);
    at += f.bytes.byteLength;
  }
  return out;
}

/** Throws if the data is not complete. */
export function decodeBlobBatch(data: Uint8Array): Map<string, Uint8Array> {
  if (data.byteLength < 4) throw new Error('the answer for many files is too short');
  const length = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0);
  const header = JSON.parse(new TextDecoder().decode(data.subarray(4, 4 + length))) as BatchHeader;
  const files = new Map<string, Uint8Array>();
  let at = 4 + length;
  for (const { sha, size } of header.files) {
    if (at + size > data.byteLength) throw new Error('the answer for many files is not complete');
    files.set(sha, data.slice(at, at + size));
    at += size;
  }
  return files;
}
