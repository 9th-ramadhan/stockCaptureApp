/**
 * Pure-JS Protobuf Wire Decoder untuk frame WebSocket biner Stockbit (CDP opcode=2).
 * Tanpa dependensi eksternal agar ringan dan aman terhadap payload terpotong/malformed.
 */

function readVarint(buffer, offset) {
  let value = 0;
  let shift = 0;
  let pos = offset;

  while (pos < buffer.length) {
    const byte = buffer[pos++];
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) {
      return [value, pos];
    }
    shift += 7;
    if (shift > 49) {
      return null;
    }
  }
  return null;
}

/**
 * Mem-parsing field level-1 dari buffer Protobuf menjadi daftar { field, wireType, value }
 * @param {Buffer} buffer
 * @returns {Array<{ field: number, wireType: number, value: number|Buffer }>}
 */
export function parseProtobufFields(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return [];
  }

  const fields = [];
  let pos = 0;

  while (pos < buffer.length) {
    const tagRes = readVarint(buffer, pos);
    if (!tagRes) break;
    const [tag, nextPos] = tagRes;
    pos = nextPos;

    const field = tag >>> 3;
    const wireType = tag & 0x07;
    if (field === 0) break;

    if (wireType === 0) {
      const valRes = readVarint(buffer, pos);
      if (!valRes) break;
      fields.push({ field, wireType, value: valRes[0] });
      pos = valRes[1];
    } else if (wireType === 1) {
      if (pos + 8 > buffer.length) break;
      fields.push({ field, wireType, value: buffer.readDoubleLE(pos) });
      pos += 8;
    } else if (wireType === 2) {
      const lenRes = readVarint(buffer, pos);
      if (!lenRes) break;
      const [len, dataStart] = lenRes;
      if (len < 0 || dataStart + len > buffer.length) break;
      fields.push({ field, wireType, value: buffer.subarray(dataStart, dataStart + len) });
      pos = dataStart + len;
    } else if (wireType === 5) {
      if (pos + 4 > buffer.length) break;
      fields.push({ field, wireType, value: buffer.readFloatLE(pos) });
      pos += 4;
    } else {
      break;
    }
  }

  return fields;
}

/**
 * Mem-parsing string pipe Orderbook Stockbit:
 * `#O|<SYMBOL>|<BID|OFFER>|<price>;<freq>;<shares>|<price>;<freq>;<shares>|...`
 * @param {string} rawStr
 * @returns {{ type: 'ORDERBOOK', symbol: string, side: 'BID'|'OFFER', levels: Array<Object> } | null}
 */
export function parseOrderbookPipeString(rawStr) {
  if (typeof rawStr !== 'string' || !rawStr.startsWith('#O|')) {
    return null;
  }

  const parts = rawStr.split('|');
  if (parts.length < 4) return null;

  const symbol = (parts[1] || '').trim().toUpperCase();
  const side = (parts[2] || '').trim().toUpperCase();
  if (!symbol || (side !== 'BID' && side !== 'OFFER')) {
    return null;
  }

  const levels = [];
  for (let i = 3; i < parts.length && levels.length < 10; i++) {
    const entry = parts[i];
    if (!entry) continue;
    const cols = entry.split(';');
    if (cols.length < 3) continue;

    const price = Number(cols[0]);
    const freq = Number(cols[1]);
    const shares = Number(cols[2]);

    if (!Number.isFinite(price) || price <= 0) continue;

    levels.push({
      price: Math.round(price),
      freq: Number.isFinite(freq) && freq >= 0 ? Math.round(freq) : 0,
      lot: Number.isFinite(shares) && shares >= 0 ? Math.round(shares / 100) : 0,
    });
  }

  return {
    type: 'ORDERBOOK',
    symbol,
    side,
    levels,
  };
}

/**
 * Menggabungkan array BID dan OFFER terpisah menjadi daftar level 1-10 standar backend
 * @param {Array<{ price: number, freq: number, lot: number }>} [bids=[]]
 * @param {Array<{ price: number, freq: number, lot: number }>} [offers=[]]
 * @param {number} [maxLevels=10]
 * @returns {Array<Object>}
 */
export function mergeBidOfferLevels(bids = [], offers = [], maxLevels = 10) {
  const safeBids = Array.isArray(bids) ? bids : [];
  const safeOffers = Array.isArray(offers) ? offers : [];
  const count = Math.min(maxLevels, Math.max(safeBids.length, safeOffers.length));
  const merged = [];

  for (let i = 0; i < count; i++) {
    const b = safeBids[i];
    const o = safeOffers[i];
    merged.push({
      level_order: i + 1,
      bidFreq: b?.freq ?? 0,
      bidLot: b?.lot ?? 0,
      bidPrice: b?.price ?? null,
      offerPrice: o?.price ?? null,
      offerLot: o?.lot ?? 0,
      offerFreq: o?.freq ?? 0,
    });
  }

  return merged;
}

function getField(fields, fieldNumber, expectedWireType) {
  return fields.find(
    (f) => f.field === fieldNumber && (expectedWireType === undefined || f.wireType === expectedWireType)
  );
}

/**
 * Mendekode payload base64 dari CDP `Network.webSocketFrameReceived` (opcode=2)
 * menjadi event Orderbook (`ORDERBOOK`) atau tick harga (`PRICE_TICK`).
 *
 * @param {string} base64Payload
 * @returns {Object|null}
 */
export function decodeStockbitBinaryFrame(base64Payload) {
  if (typeof base64Payload !== 'string' || base64Payload.length < 4) {
    return null;
  }

  let buffer;
  try {
    buffer = Buffer.from(base64Payload, 'base64');
  } catch {
    return null;
  }
  if (!buffer || buffer.length === 0) return null;

  const topFields = parseProtobufFields(buffer);
  if (topFields.length === 0) return null;

  // 1. Field 10: Orderbook Side Update (#O|SYMBOL|BID/OFFER|...)
  const f10 = getField(topFields, 10, 2);
  if (f10) {
    const subFields = parseProtobufFields(f10.value);
    const fPipe = getField(subFields, 2, 2);
    if (fPipe) {
      const parsedOb = parseOrderbookPipeString(fPipe.value.toString('utf8'));
      if (parsedOb) {
        const fSym = getField(subFields, 1, 2);
        if (fSym) {
          const sym = fSym.value.toString('utf8').trim().toUpperCase();
          if (sym) parsedOb.symbol = sym;
        }
        return parsedOb;
      }
    }
  }

  // 2. Field 9: Live Price Summary Tick (field 1=symbol, field 2=lastPrice, field 6=prevClose)
  const f9 = getField(topFields, 9, 2);
  if (f9) {
    const subFields = parseProtobufFields(f9.value);
    const fSym = getField(subFields, 1, 2);
    const fLast = getField(subFields, 2, 1);
    const fPrev = getField(subFields, 6, 1);

    const symbol = fSym ? fSym.value.toString('utf8').trim().toUpperCase() : '';
    const lastPrice = fLast ? Number(fLast.value) : NaN;
    const prevClose = fPrev ? Number(fPrev.value) : NaN;

    if (symbol && Number.isFinite(lastPrice) && lastPrice > 0) {
      let priceChangePct = null;
      if (Number.isFinite(prevClose) && prevClose > 0) {
        priceChangePct = Number((((lastPrice - prevClose) / prevClose) * 100).toFixed(2));
      }
      return {
        type: 'PRICE_TICK',
        symbol,
        lastPrice: Math.round(lastPrice),
        priceChangePct,
      };
    }
  }

  // 3. Field 12: Candle / Minute Bar Update (field 1=symbol, field 6=close/lastPrice, field 8.field 2=changePct)
  const f12 = getField(topFields, 12, 2);
  if (f12) {
    const subFields = parseProtobufFields(f12.value);
    const fSym = getField(subFields, 1, 2);
    const fClose = getField(subFields, 6, 1);
    const fDelta = getField(subFields, 8, 2);

    const symbol = fSym ? fSym.value.toString('utf8').trim().toUpperCase() : '';
    const lastPrice = fClose ? Number(fClose.value) : NaN;

    let priceChangePct = null;
    if (fDelta) {
      const deltaFields = parseProtobufFields(fDelta.value);
      const fPct = getField(deltaFields, 2, 1);
      if (fPct && Number.isFinite(fPct.value)) {
        priceChangePct = Number(Number(fPct.value).toFixed(2));
      }
    }

    if (symbol && Number.isFinite(lastPrice) && lastPrice > 0) {
      return {
        type: 'PRICE_TICK',
        symbol,
        lastPrice: Math.round(lastPrice),
        priceChangePct,
      };
    }
  }

  return null;
}
