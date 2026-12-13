// Setup file of the default test project. The runtime has no native base64 and
// hex functions for Uint8Array, as in Node 24 and in older WebViews. Thus the
// tests use the fallback code of the plugin.

const proto = Uint8Array.prototype as unknown as Record<string, unknown>;
delete proto.toBase64;
delete proto.toHex;
