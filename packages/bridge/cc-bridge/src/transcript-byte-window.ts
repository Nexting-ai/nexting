// Bound hydrated JSON bytes, not entry count. Keep every entry intact and
// preserve absolute indexes in both paging directions. One indivisible entry
// may exceed the budget; never truncate a patch/message to make a page fit.
export function byteBoundTranscript<T>(
  entries: T[], startIndex: number, maxBytes?: number, preferTail = false,
): { entries: T[]; startIndex: number } {
  if (!Number.isSafeInteger(maxBytes) || !maxBytes || maxBytes < 1) {
    return { entries, startIndex };
  }
  const budget = Math.min(maxBytes, 192 * 1024);
  let bytes = 2;
  let count = 0;
  for (let offset = 0; offset < entries.length; offset++) {
    const index = preferTail ? entries.length - 1 - offset : offset;
    // Short entries still acquire encrypted-field envelopes. Reserving bytes
    // per entry prevents a page of tiny messages from ballooning after sealing.
    const size = Buffer.byteLength(JSON.stringify(entries[index]), "utf8")
      + 512 + (count ? 1 : 0);
    if (count && bytes + size > budget) break;
    bytes += size;
    count++;
  }
  const skip = preferTail ? entries.length - count : 0;
  return { entries: entries.slice(skip, skip + count), startIndex: startIndex + skip };
}
