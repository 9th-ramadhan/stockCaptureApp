export const DEFAULT_BUY_FEE_RATE = 0.0015;
export const DEFAULT_SELL_FEE_RATE = 0.0025;

/**
 * Mengembalikan fraksi harga (tick size) resmi BEI berdasarkan rentang harga saham.
 */
export function getIdxTickSize(price) {
  const p = Number(price);
  if (!Number.isFinite(p) || p <= 0) return 1;
  if (p < 200) return 1;
  if (p < 500) return 2;
  if (p < 2000) return 5;
  if (p < 5000) return 10;
  return 25;
}

/**
 * Membulatkan harga ke fraksi (tick size) resmi BEI terdekat sesuai arah.
 */
export function snapPriceToIdxTick(price, direction = 'nearest') {
  const num = Number(price);
  if (!Number.isFinite(num) || num <= 0) return null;

  const tick = getIdxTickSize(num);
  const dir = String(direction || 'nearest').toLowerCase();
  let snapped;
  if (dir === 'ceil') {
    snapped = Math.ceil(num / tick) * tick;
  } else if (dir === 'floor') {
    snapped = Math.floor(num / tick) * tick;
  } else {
    snapped = Math.round(num / tick) * tick;
  }
  return Math.max(1, Math.round(snapped));
}

/**
 * Menaikkan/menurunkan harga sebanyak N tick BEI secara aman lintas batas fraksi (200, 500, 2000, 5000).
 */
export function stepPriceByIdxTick(price, deltaTicks) {
  const num = Number(price);
  if (!Number.isFinite(num) || num <= 0) return null;
  let current = snapPriceToIdxTick(num, 'nearest') || Math.max(1, Math.round(num));
  const steps = Math.trunc(Number(deltaTicks) || 0);
  if (steps === 0) return current;

  if (steps > 0) {
    for (let i = 0; i < steps; i += 1) {
      current += getIdxTickSize(current);
    }
    return current;
  }

  for (let i = 0; i < Math.abs(steps); i += 1) {
    const step = current <= 200 ? 1 : current <= 500 ? 2 : current <= 2000 ? 5 : current <= 5000 ? 10 : 25;
    current = Math.max(1, current - step);
  }
  return current;
}

/**
 * Menghitung titik impas harga jual minimum (BEP + estimasi fee jual) yang sesuai tick BEI.
 */
export function calculateSellBreakEven(averagePrice, sellFeeRate = DEFAULT_SELL_FEE_RATE) {
  const avg = Number(averagePrice);
  if (!Number.isFinite(avg) || avg <= 0) return null;

  const rate =
    Number.isFinite(Number(sellFeeRate)) && Number(sellFeeRate) >= 0 && Number(sellFeeRate) < 0.2
      ? Number(sellFeeRate)
      : DEFAULT_SELL_FEE_RATE;
  const rawBreakEvenPrice = Number((avg / (1 - rate)).toFixed(4));
  const minNonLossPrice = snapPriceToIdxTick(rawBreakEvenPrice, 'ceil');

  return {
    averagePrice: avg,
    sellFeeRate: rate,
    rawBreakEvenPrice,
    minNonLossPrice,
  };
}

function clampAndSnapToBounds(rawPrice, { ara = null, arb = null } = {}) {
  const num = Number(rawPrice);
  if (!Number.isFinite(num) || num <= 0) return null;
  let price = snapPriceToIdxTick(num, 'nearest');
  const numAra = Number(ara);
  const numArb = Number(arb);
  if (Number.isFinite(numAra) && numAra > 0 && price > numAra) {
    price = Math.round(numAra);
  }
  if (Number.isFinite(numArb) && numArb > 0 && price < numArb) {
    price = Math.round(numArb);
  }
  return price;
}

/**
 * Menentukan harga order otomatis setelah user melakukan search emiten:
 * - BUY: mengikuti harga pasar valid BEI dalam rentang [ARB, ARA].
 * - SELL: mengikuti harga pasar yang >= BEP+fee jual; jika harga pasar sedang rugi,
 *   otomatis menaikkan harga ke BEP+fee (selama <= ARA) agar order jual tidak merugi.
 */
export function computeRecommendedOrderPrice({ side, quote, holding = null } = {}) {
  if (!quote) {
    return {
      price: null,
      reason: '',
      warning: '',
      autoRaisedToBreakEven: false,
      belowBreakEvenAtAra: false,
      breakEven: null,
    };
  }

  const ara = quote.ara ?? null;
  const arb = quote.arb ?? null;

  if (side === 'BUY') {
    const rawMarket =
      quote.suggestedBuyPrice ??
      quote.bestOffer ??
      quote.lastPrice ??
      quote.bestBid ??
      quote.previousPrice;
    const price = clampAndSnapToBounds(rawMarket, { ara, arb });
    const sourceLabel = quote.bestOffer
      ? `Best Offer (Rp ${Math.round(quote.bestOffer).toLocaleString('id-ID')})`
      : quote.lastPrice
        ? `Harga Last (Rp ${Math.round(quote.lastPrice).toLocaleString('id-ID')})`
        : 'harga pasar valid BEI';
    return {
      price,
      reason: price
        ? `Harga beli otomatis diisi sesuai ${sourceLabel}, fraksi BEI (tick ${getIdxTickSize(price)}), dan batas ARB-ARA.`
        : 'Harga pasar belum tersedia; masukkan harga manual sesuai tick BEI.',
      warning: '',
      autoRaisedToBreakEven: false,
      belowBreakEvenAtAra: false,
      breakEven: null,
    };
  }

  const breakEven = calculateSellBreakEven(holding?.averagePrice, quote.sellFeeRate);
  const candidates = [
    quote.bestBid,
    quote.lastPrice,
    quote.suggestedSellMarketPrice,
    quote.bestOffer,
    quote.previousPrice,
  ]
    .map((p) => clampAndSnapToBounds(p, { ara, arb }))
    .filter((p) => p !== null);

  if (!breakEven) {
    const fallback = candidates[0] ?? null;
    return {
      price: fallback,
      reason: fallback ? 'Harga jual otomatis diisi mengikuti harga pasar.' : '',
      warning: '',
      autoRaisedToBreakEven: false,
      belowBreakEvenAtAra: false,
      breakEven: null,
    };
  }

  const profitableMarket = candidates.find((p) => p >= breakEven.minNonLossPrice);
  if (profitableMarket !== undefined) {
    return {
      price: profitableMarket,
      reason: `Harga jual diisi mengikuti harga pasar yang sudah >= BEP+fee (Rp ${breakEven.minNonLossPrice.toLocaleString('id-ID')}).`,
      warning: '',
      autoRaisedToBreakEven: false,
      belowBreakEvenAtAra: false,
      breakEven,
    };
  }

  const numAra = Number(ara);
  if (Number.isFinite(numAra) && numAra > 0 && breakEven.minNonLossPrice > numAra) {
    return {
      price: Math.round(numAra),
      reason: `Harga BEP+fee (Rp ${breakEven.minNonLossPrice.toLocaleString('id-ID')}) di atas ARA hari ini (Rp ${Math.round(numAra).toLocaleString('id-ID')}). Diisi maksimal ke ARA.`,
      warning: 'Harga BEP+fee melebihi ARA hari ini — menjual hari ini tetap berada di bawah titik impas.',
      autoRaisedToBreakEven: false,
      belowBreakEvenAtAra: true,
      breakEven,
    };
  }

  return {
    price: breakEven.minNonLossPrice,
    reason: `Harga pasar saat ini berada di bawah BEP+fee (Rp ${breakEven.minNonLossPrice.toLocaleString('id-ID')}), sehingga harga jual dinaikkan otomatis ke titik impas agar tidak merugi.`,
    warning: '',
    autoRaisedToBreakEven: true,
    belowBreakEvenAtAra: false,
    breakEven,
  };
}
