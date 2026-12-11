// JavaScriptCore runs the same frame codec as the independent Web client.
// CryptoKit and Keychain perform the platform-specific operations.
export const invoke = (name, ...args) => {
  const result = JSON.parse(nativeCall(name, JSON.stringify(args)));
  if (result.error) throw new Error(result.error);
  return result.value;
};
export const base64 = (bytes) => invoke("base64", Array.from(bytes));
const bytes = (encoded) => Uint8Array.from(invoke("bytes", encoded));
export const seal = async (value, key, aad) =>
  invoke("seal", value, base64(key), aad);
export const open = async (value, key, aad) => {
  // Snapshot fields share a large authenticated manifest. Passing AAD as a
  // string preserves its bytes without JSON-escaping it again for each field.
  const result = nativeOpenEnvelope(value, base64(key), aad);
  if (result.error) throw new Error(result.error);
  return result.value;
};
export const wrap = async (value, publicKey, session) =>
  invoke("wrap", base64(value), publicKey, session);
export const unwrap = async (value, identity, session) =>
  bytes(invoke("unwrap", value, identity.handle, session));
export const openBytes = async (value, key, aad) =>
  bytes(invoke("openBytes", base64(value), base64(key), aad));
export const sealBytes = async (value, key, aad) =>
  bytes(invoke("sealBytes", base64(value), base64(key), aad));
export const unbase64 = (encoded) => bytes(encoded);
export const pairingMac = async (secret, info, message) => invoke("pairingMac", secret, info, message);
