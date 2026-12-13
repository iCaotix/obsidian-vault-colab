// Without the native functions of Uint8Array, the tests use the fallback code of
// the plugin, as in WebViews that do not have them.

const proto = Uint8Array.prototype as unknown as Record<string, unknown>;
delete proto.toBase64;
delete proto.toHex;
