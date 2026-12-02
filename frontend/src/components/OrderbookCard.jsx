import { memo } from 'react';
import { formatInt, formatPercent, formatTimeMs } from '../utils/formatters.js';

function normalizeLevelRow(raw, idx) {
  if (!raw) {
    return {
      level: idx + 1,
      bidFreq: null,
      bidLot: null,
      bidPrice: null,
      offerPrice: null,
      offerLot: null,
      offerFreq: null,
    };
  }
  return {
    level: raw.level_order ?? idx + 1,
    bidFreq: raw.bidFreq ?? raw.bid_freq ?? null,
    bidLot: raw.bidLot ?? raw.bid_lot ?? null,
    bidPrice: raw.bidPrice ?? raw.bid_price ?? null,
    offerPrice: raw.offerPrice ?? raw.offer_price ?? null,
    offerLot: raw.offerLot ?? raw.offer_lot ?? null,
    offerFreq: raw.offerFreq ?? raw.offer_freq ?? null,
  };
}

function OrderbookCard({ data, flash }) {
  const symbol = data?.symbol || '-';
  const lastPrice = data?.lastPrice ?? null;
  const pct = data?.priceChangePct ?? null;
  const capturedAt = data?.capturedAt ?? null;
  const rawList = Array.isArray(data?.orderbook) ? data.orderbook : [];

  const rows = Array.from({ length: 10 }, (_, idx) => normalizeLevelRow(rawList[idx], idx));

  const totalBidLot = rows.reduce((sum, r) => sum + (Number(r.bidLot) || 0), 0);
  const totalOfferLot = rows.reduce((sum, r) => sum + (Number(r.offerLot) || 0), 0);

  let pctClass = 'pct-flat';
  if (pct !== null && pct !== undefined && !Number.isNaN(Number(pct))) {
    if (Number(pct) > 0) pctClass = 'pct-up';
    else if (Number(pct) < 0) pctClass = 'pct-down';
  }

  let flashClass = '';
  if (flash?.dir === 'up') flashClass = 'flash-up';
  else if (flash?.dir === 'down') flashClass = 'flash-down';
  else if (flash?.dir === 'tick') flashClass = 'flash-tick';

  return (
    <div className={`ob-card ${flashClass}`}>
      <div className="ob-card-header">
        <div className="ob-symbol-group">
          <span className="ob-symbol">{symbol}</span>
          {data?.marketSession && <span className="badge badge-muted">{data.marketSession}</span>}
          {data?.source && (
            <span className="badge badge-muted" title={`Sumber update terakhir: ${data.source}`}>
              {data.source}
            </span>
          )}
        </div>
        <div className="ob-price-group">
          <span className={`ob-price mono ${pctClass}`}>{formatInt(lastPrice)}</span>
          <span className={`ob-pct mono ${pctClass}`}>{formatPercent(pct)}</span>
          <span className="ob-time mono" title={capturedAt || ''}>
            {formatTimeMs(capturedAt)}
          </span>
        </div>
      </div>

      <div className="table-wrap">
        <table className="ob-table">
          <thead>
            <tr>
              <th className="num">Bid Freq</th>
              <th className="num">Bid Lot</th>
              <th className="num col-bid-price">Bid Price</th>
              <th className="num col-offer-price">Offer Price</th>
              <th className="num">Offer Lot</th>
              <th className="num">Offer Freq</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.level}>
                <td className="num mono muted">{row.bidPrice ? formatInt(row.bidFreq) : '-'}</td>
                <td className="num mono">{row.bidPrice ? formatInt(row.bidLot) : '-'}</td>
                <td className="num mono bid-price">{row.bidPrice ? formatInt(row.bidPrice) : '-'}</td>
                <td className="num mono offer-price">{row.offerPrice ? formatInt(row.offerPrice) : '-'}</td>
                <td className="num mono">{row.offerPrice ? formatInt(row.offerLot) : '-'}</td>
                <td className="num mono muted">{row.offerPrice ? formatInt(row.offerFreq) : '-'}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td className="muted">Total</td>
              <td className="num mono strong">{formatInt(totalBidLot)}</td>
              <td className="num muted" colSpan={2}>
                10 Level
              </td>
              <td className="num mono strong">{formatInt(totalOfferLot)}</td>
              <td className="muted">Total</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  );
}

export default memo(OrderbookCard);
