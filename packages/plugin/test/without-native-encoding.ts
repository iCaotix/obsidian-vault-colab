// Setup file of the default test project: the runtime has no native
// Uint8Array base64 or hex, as in Node 24 and older WebViews, so the
// hand-written fallbacks run.

const proto = Uint8Array.prototype as unknown as Record<string, unknown>;
delete proto.toBase64;
delete proto.toHex;
