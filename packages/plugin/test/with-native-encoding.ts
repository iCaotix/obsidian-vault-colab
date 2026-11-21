// Setup file of the native-encoding test project: the plugin's encoders take
// the native path, as on Obsidian 1.15's runtimes.
//
// Node 24 has no Uint8Array base64 or hex. Its --js-base-64 flag turns on an
// unfinished V8 version that encodes a subarray from the start of its buffer
// and gets hex digits wrong, so stand-ins on Buffer take their place there. A
// Node that has the methods natively keeps its own.

type Encoders = { toBase64?: () => string; toHex?: () => string };
const proto = Uint8Array.prototype as Uint8Array & Encoders;
const view = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
proto.toBase64 ??= function (this: Uint8Array) {
  return view(this).toString('base64');
};
proto.toHex ??= function (this: Uint8Array) {
  return view(this).toString('hex');
};
