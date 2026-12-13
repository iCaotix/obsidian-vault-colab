// Setup file of the native-encoding test project. The encoders of the plugin
// use the native functions, as in the runtimes of Obsidian 1.15.
//
// Uint8Array in Node 24 has no base64 and hex functions. The flag --js-base-64
// of Node starts an incomplete V8 version. That version encodes a subarray from
// the start of its buffer, and gives incorrect hex digits. Thus functions on
// Buffer replace the native functions there. A Node version that has the
// functions keeps its own.

type Encoders = { toBase64?: () => string; toHex?: () => string };
const proto = Uint8Array.prototype as Uint8Array & Encoders;
const view = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
proto.toBase64 ??= function (this: Uint8Array) {
  return view(this).toString('base64');
};
proto.toHex ??= function (this: Uint8Array) {
  return view(this).toString('hex');
};
