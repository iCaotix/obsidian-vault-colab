// The plugin uses the native base64 and hex functions of Uint8Array where a
// runtime has them.
//
// Node can have no such functions. Its flag --js-base-64 starts an incomplete
// version. That version encodes a subarray from the start of its buffer, and
// gives incorrect hex digits. Thus functions on Buffer replace the native
// functions here. A Node version that has the functions keeps its own.

type Encoders = { toBase64?: () => string; toHex?: () => string };
const proto = Uint8Array.prototype as Uint8Array & Encoders;
const view = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
proto.toBase64 ??= function (this: Uint8Array) {
  return view(this).toString('base64');
};
proto.toHex ??= function (this: Uint8Array) {
  return view(this).toString('hex');
};
