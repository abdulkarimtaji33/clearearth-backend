/**
 * Inventory dashboard: stock, movement, ageing, turnaround and sales figures worked out from the material tracking
 * lots (warehouse_batches), their movement history and the completed outbounds. Nothing here is stored; it is all
 * calculated when the page is opened.
 *
 * A lot's quantity is what was received. Groups split from it (child lots) take quantity out of it, so a lot's own
 * stock is "received minus what its groups hold", and every group is stock in its own right.
 */
const db = require('../models');

const FINAL = ['sold', 'transferred', 'disposed', 'destroyed'];
const STATUS_LABELS = {
  inspection_pending: 'Inspection pending', inspected: 'Inspected', in_refurbishment: 'In refurbishment', in_dismantling: 'In dismantling',
  in_recycling: 'In recycling', ready_for_sale: 'Ready for sale', for_destruction: 'For destruction', destroyed: 'Destroyed',
  sold: 'Sold', transferred: 'Transferred', disposed: 'Disposed',
};
const CATEGORY_LABELS = {
  reusable: 'Good / reusable', refurbishable: 'Refurbishable', dismantling: 'For dismantling', recyclable: 'Recyclable', destruction: 'For destruction',
};
const DAY = 86400000;
const PERIODS = [30, 90, 180, 365];

const n = (v) => Number(v) || 0;
const r2 = (v) => Math.round(n(v) * 100) / 100;
const ids = (list) => (list || []).map(Number).filter((x) => Number.isInteger(x) && x >= 0).join(',') || '0';
const q = (sql, replacements) => db.sequelize.query(sql, { replacements, type: db.sequelize.QueryTypes.SELECT });

/** Add `qty` under `key` in a Map of totals. */
const add = (map, key, qty, extra = 0) => {
  const cur = map.get(key) || { qty: 0, extra: 0 };
  cur.qty += qty; cur.extra += extra;
  map.set(key, cur);
};
/** Map of totals -> rows sorted by quantity, biggest first, the tail folded into "Other". */
const toRows = (map, { top = 8, labelOf = (k) => k } = {}) => {
  const rows = [...map.entries()].map(([k, v]) => ({ key: k, label: labelOf(k), qty: r2(v.qty), value: r2(v.extra) })).sort((a, b) => b.qty - a.qty);
  if (rows.length <= top) return rows;
  const rest = rows.slice(top);
  return [...rows.slice(0, top), { key: '__other', label: `Other (${rest.length})`, qty: r2(rest.reduce((s, x) => s + x.qty, 0)), value: r2(rest.reduce((s, x) => s + x.value, 0)) }];
};
const avg = (list) => (list.length ? r2(list.reduce((s, x) => s + x, 0) / list.length) : null);
const monthKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

/**
 * @param {number} tenantId
 * @param {{days?: number|string, uom?: string}} opts
 * @param {{typeIds?: number[]|null, showMoney?: boolean}} scope  material type limit and whether prices may be shown
 */
const build = async (tenantId, opts = {}, scope = {}) => {
  const typeIds = scope.typeIds || null;
  const showMoney = scope.showMoney !== false;
  const days = PERIODS.includes(Number(opts.days)) ? Number(opts.days) : 90;
  const now = new Date();
  const from = new Date(now.getTime() - days * DAY);
  const prevFrom = new Date(now.getTime() - 2 * days * DAY);
  const typeLimit = typeIds ? `AND gi.material_type_id IN (${ids(typeIds)})` : '';
  const outTypeLimit = typeIds ? `AND oi.material_type_id IN (${ids(typeIds)})` : '';

  const [lots, conditionRows, moveRows, outRows] = await Promise.all([
    q(`SELECT b.id, b.parent_batch_id, b.batch_code, b.grn_id, b.customer_name, b.item_name, b.quantity, b.unit_of_measure, b.status, b.location,
              b.handling_category, b.received_at, g.grn_number, COALESCE(mt.display_name, mt.value, 'Not set') AS material_type
         FROM warehouse_batches b
         LEFT JOIN grn_items gi ON gi.id = b.grn_item_id
         LEFT JOIN material_types mt ON mt.id = gi.material_type_id
         LEFT JOIN grn g ON g.id = b.grn_id
        WHERE b.tenant_id = ? ${typeLimit}`, [tenantId]).catch(async () => q(
      `SELECT b.id, b.parent_batch_id, b.batch_code, b.grn_id, b.customer_name, b.item_name, b.quantity, b.unit_of_measure, b.status, b.location,
              b.handling_category, b.received_at, g.grn_number, COALESCE(mt.display_name, mt.value, 'Not set') AS material_type
         FROM warehouse_batches b
         LEFT JOIN grn_items gi ON gi.id = b.grn_item_id
         LEFT JOIN material_types mt ON mt.id = gi.material_type_id
         LEFT JOIN grns g ON g.id = b.grn_id
        WHERE b.tenant_id = ? ${typeLimit}`, [tenantId])),
    q(`SELECT bt.batch_id, t.name FROM warehouse_batch_tags bt JOIN warehouse_tags t ON t.id = bt.tag_id
        WHERE t.tag_group = 'condition' AND t.tenant_id = ? ORDER BY bt.batch_id, bt.tag_id`, [tenantId]),
    q(`SELECT m.batch_id, MAX(m.created_at) AS last_at,
              MIN(CASE WHEN m.action = 'inspect' THEN m.created_at END) AS inspected_at,
              MIN(CASE WHEN m.action = 'sell' THEN m.created_at END) AS sold_at
         FROM warehouse_movements m WHERE m.tenant_id = ? GROUP BY m.batch_id`, [tenantId]),
    q(`SELECT oi.quantity, oi.unit_value, oi.unit_of_measure, oi.warehouse_batch_id, o.outbound_type, o.currency, o.completed_at,
              COALESCE(NULLIF(c.company_name, ''), NULLIF(s.company_name, ''), 'Not specified') AS buyer,
              COALESCE(mt.display_name, mt.value, 'Not set') AS material_type, b.handling_category
         FROM outbound_items oi
         JOIN outbounds o ON o.id = oi.outbound_id AND o.tenant_id = ? AND o.status = 'completed'
         LEFT JOIN companies c ON c.id = o.company_id
         LEFT JOIN suppliers s ON s.id = o.supplier_id
         LEFT JOIN material_types mt ON mt.id = oi.material_type_id
         LEFT JOIN warehouse_batches b ON b.id = oi.warehouse_batch_id
        WHERE o.completed_at IS NOT NULL ${outTypeLimit}`, [tenantId]),
  ]);

  // ── stock rows: the part of every lot nobody has split off, plus every group ──────────────────────────────────
  const conditionOf = new Map();
  conditionRows.forEach((c) => { if (!conditionOf.has(c.batch_id)) conditionOf.set(c.batch_id, c.name); });
  const byId = new Map(lots.map((l) => [l.id, l]));
  const heldByGroups = new Map();
  lots.forEach((l) => { if (l.parent_batch_id) heldByGroups.set(l.parent_batch_id, (heldByGroups.get(l.parent_batch_id) || 0) + n(l.quantity)); });
  const moveOf = new Map(moveRows.map((m) => [m.batch_id, m]));

  const stock = [];
  lots.forEach((l) => {
    const root = !l.parent_batch_id;
    const qty = root ? n(l.quantity) - (heldByGroups.get(l.id) || 0) : n(l.quantity);
    if (qty <= 0.0001) return;
    const parent = root ? l : byId.get(l.parent_batch_id) || l;
    stock.push({
      lotId: l.id, code: l.batch_code, qty, uom: l.unit_of_measure || 'Piece', status: l.status, location: l.location || 'No location',
      category: root ? null : l.handling_category, condition: conditionOf.get(l.id) || conditionOf.get(parent.id) || null,
      item: l.item_name || 'Item', material: l.material_type, received: l.received_at ? new Date(l.received_at) : null,
      customer: parent.customer_name || 'Not recorded', grn: parent.grn_number || null,
      receivedRoot: root,
    });
  });

  const onHandAll = stock.filter((s) => !FINAL.includes(s.status));
  const uomTotals = new Map();
  onHandAll.forEach((s) => add(uomTotals, s.uom, s.qty));
  // Quantities are shown in one unit at a time (pieces and tons cannot be added together).
  const uoms = [...uomTotals.entries()].sort((a, b) => b[1].qty - a[1].qty).map(([u, v]) => ({ uom: u, qty: r2(v.qty) }));
  const allUoms = new Set([...stock.map((s) => s.uom), ...outRows.map((o) => o.unit_of_measure).filter(Boolean)]);
  const uom = opts.uom && allUoms.has(opts.uom) ? opts.uom : (uoms[0]?.uom || [...allUoms][0] || 'Piece');
  const unitList = [...new Set([...uoms.map((u) => u.uom), ...allUoms])];

  const onHand = onHandAll.filter((s) => s.uom === uom);
  const inPeriod = (d, a, b) => d && d >= a && d < b;

  // ── received (inbound) ──────────────────────────────────────────────────────────────────────────────────────────
  const roots = lots.filter((l) => !l.parent_batch_id && (l.unit_of_measure || 'Piece') === uom && l.received_at);
  const receivedIn = (a, b) => roots.filter((l) => inPeriod(new Date(l.received_at), a, b));
  const receivedNow = receivedIn(from, now);
  const receivedPrev = receivedIn(prevFrom, from);
  const sum = (list, f) => list.reduce((s, x) => s + f(x), 0);

  const inboundCustomer = new Map(); const inboundGrn = new Map();
  receivedNow.forEach((l) => {
    add(inboundCustomer, l.customer_name || 'Not recorded', n(l.quantity));
    add(inboundGrn, l.grn_number || l.batch_code, n(l.quantity));
  });

  // ── outbound (completed outbounds in the period) ────────────────────────────────────────────────────────────────
  const outs = outRows.filter((o) => (o.unit_of_measure || 'Piece') === uom).map((o) => ({ ...o, at: new Date(o.completed_at), qty: n(o.quantity) }));
  const outNow = outs.filter((o) => inPeriod(o.at, from, now));
  const outPrev = outs.filter((o) => inPeriod(o.at, prevFrom, from));
  const sales = (list) => list.filter((o) => o.outbound_type === 'sale' && n(o.unit_value) > 0);
  // Prices in more than one currency cannot be added; the most used currency is shown and the rest left out.
  const cur = new Map();
  sales(outRows.filter((o) => inPeriod(new Date(o.completed_at), prevFrom, now))).forEach((o) => cur.set(o.currency || 'AED', (cur.get(o.currency || 'AED') || 0) + 1));
  const currency = [...cur.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 'AED';
  const sameCur = (list) => list.filter((o) => (o.currency || 'AED') === currency);
  const value = (list) => sum(sameCur(sales(list)), (o) => o.qty * n(o.unit_value));

  const outBuyer = new Map(); const outType = new Map();
  outNow.forEach((o) => {
    const v = o.outbound_type === 'sale' && (o.currency || 'AED') === currency ? o.qty * n(o.unit_value) : 0;
    add(outBuyer, o.buyer, o.qty, v); add(outType, o.material_type, o.qty, v);
  });

  const priceBy = (keyOf) => {
    const m = new Map();
    sameCur(sales(outNow)).forEach((o) => add(m, keyOf(o), o.qty, o.qty * n(o.unit_value)));
    return [...m.entries()].map(([k, v]) => ({ key: k, label: k, qty: r2(v.qty), value: r2(v.extra), avgPrice: r2(v.extra / v.qty) })).sort((a, b) => b.qty - a.qty).slice(0, 8);
  };

  // ── net movement by month ───────────────────────────────────────────────────────────────────────────────────────
  const months = [];
  const monthsBack = Math.min(12, Math.max(3, Math.ceil(days / 30)));
  for (let i = monthsBack - 1; i >= 0; i -= 1) months.push(new Date(now.getFullYear(), now.getMonth() - i, 1));
  const monthly = months.map((m) => {
    const k = monthKey(m);
    const inbound = sum(roots.filter((l) => monthKey(new Date(l.received_at)) === k), (l) => n(l.quantity));
    const outbound = sum(outs.filter((o) => monthKey(o.at) === k), (o) => o.qty);
    return { month: m.toLocaleString('en', { month: 'short', year: '2-digit' }), inbound: r2(inbound), outbound: r2(outbound), net: r2(inbound - outbound) };
  });

  // ── stock splits on hand ────────────────────────────────────────────────────────────────────────────────────────
  const group = (list, keyOf, extra) => { const m = new Map(); list.forEach((s) => add(m, keyOf(s), s.qty)); return toRows(m, extra); };
  const byStatus = group(onHand, (s) => s.status, { top: 20, labelOf: (k) => STATUS_LABELS[k] || k });
  const byMaterial = group(onHand, (s) => s.material, { top: 8 });
  const byItem = group(onHand, (s) => s.item, { top: 8 });
  const byLocation = group(onHand, (s) => s.location, { top: 8 });
  const byCondition = group(onHand, (s) => s.condition || 'No condition tag', { top: 8 });

  // Disposition of everything received in the period (what it has been sorted into so far).
  const periodRootIds = new Set(receivedNow.map((l) => l.id));
  const dispo = new Map();
  stock.filter((s) => s.uom === uom && (s.receivedRoot ? periodRootIds.has(s.lotId) : periodRootIds.has(byId.get(s.lotId)?.parent_batch_id))).forEach((s) => {
    add(dispo, s.category || '__none', s.qty);
  });
  const disposition = toRows(dispo, { top: 8, labelOf: (k) => (k === '__none' ? 'Not yet sorted' : CATEGORY_LABELS[k] || k) });

  // Ageing of the stock on hand, by days since it was received.
  const ageBuckets = [['0–30 days', 0, 30], ['31–60 days', 31, 60], ['61–90 days', 61, 90], ['Over 90 days', 91, Infinity]];
  const ageOf = (s) => (s.received ? Math.floor((now - s.received) / DAY) : 0);
  const ageing = ageBuckets.map(([label, lo, hi]) => ({ label, qty: r2(sum(onHand.filter((s) => ageOf(s) >= lo && ageOf(s) <= hi), (s) => s.qty)), lots: onHand.filter((s) => ageOf(s) >= lo && ageOf(s) <= hi).length }));

  // Slow-moving: on hand and untouched for 60+ days.
  const idleOf = (s) => {
    const last = moveOf.get(s.lotId)?.last_at ? new Date(moveOf.get(s.lotId).last_at) : s.received;
    return last ? Math.floor((now - last) / DAY) : 0;
  };
  const slow = onHand.map((s) => ({ ...s, idle: idleOf(s) })).filter((s) => s.idle >= 60).sort((a, b) => b.idle - a.idle);
  const slowMoving = { count: slow.length, qty: r2(sum(slow, (s) => s.qty)), rows: slow.slice(0, 10).map((s) => ({ lotId: s.lotId, code: s.code, item: s.item, qty: r2(s.qty), uom, status: s.status, statusLabel: STATUS_LABELS[s.status] || s.status, location: s.location, idleDays: s.idle })) };

  // ── turnaround (per lot, from its movement history) ─────────────────────────────────────────────────────────────
  const toInspect = []; const inspectToSale = []; const toSale = [];
  lots.forEach((l) => {
    const m = moveOf.get(l.id); const rec = l.received_at ? new Date(l.received_at) : null;
    if (!m || !rec) return;
    const ins = m.inspected_at ? new Date(m.inspected_at) : null; const sold = m.sold_at ? new Date(m.sold_at) : null;
    if (ins && ins >= rec) toInspect.push((ins - rec) / DAY);
    if (sold && sold >= rec) toSale.push((sold - rec) / DAY);
    if (ins && sold && sold >= ins) inspectToSale.push((sold - ins) / DAY);
  });
  const turnaround = { receivedToInspected: avg(toInspect), inspectedToSold: avg(inspectToSale), receivedToSold: avg(toSale), lotsMeasured: toSale.length };

  const pending = onHandAll.filter((s) => s.status === 'inspection_pending');
  const pendingQty = sum(pending.filter((s) => s.uom === uom), (s) => s.qty);
  const out = {
    days, uom, uoms: unitList.map((u) => ({ uom: u, onHand: r2(uomTotals.get(u)?.qty || 0) })), currency: showMoney ? currency : null, showMoney,
    kpis: {
      onHand: r2(sum(onHand, (s) => s.qty)), onHandLots: onHand.length,
      received: r2(sum(receivedNow, (l) => n(l.quantity))), receivedPrev: r2(sum(receivedPrev, (l) => n(l.quantity))),
      outbound: r2(sum(outNow, (o) => o.qty)), outboundPrev: r2(sum(outPrev, (o) => o.qty)),
      net: r2(sum(receivedNow, (l) => n(l.quantity)) - sum(outNow, (o) => o.qty)),
      pendingInspectionLots: pending.length, pendingInspectionQty: r2(pendingQty),
      aged90Qty: ageing[3].qty, slowMovingLots: slowMoving.count,
      avgDaysToSell: turnaround.receivedToSold,
    },
    monthly, byStatus, byMaterial, byItem, byLocation, byCondition, disposition, ageing, slowMoving, turnaround,
    inbound: { byCustomer: toRows(inboundCustomer), byGrn: toRows(inboundGrn) },
    outbound: { byBuyer: toRows(outBuyer), byType: toRows(outType) },
  };
  if (showMoney) {
    out.kpis.salesValue = r2(value(outNow)); out.kpis.salesValuePrev = r2(value(outPrev));
    out.kpis.avgSalePrice = (() => { const s = sameCur(sales(outNow)); const qty = sum(s, (o) => o.qty); return qty ? r2(sum(s, (o) => o.qty * n(o.unit_value)) / qty) : null; })();
    out.avgPrice = { byType: priceBy((o) => o.material_type), byCondition: priceBy((o) => CATEGORY_LABELS[o.handling_category] || 'Not classified') };
    out.salesInOtherCurrency = sales(outNow).length - sameCur(sales(outNow)).length;
  } else {
    out.outbound.byBuyer.forEach((r) => { delete r.value; }); out.outbound.byType.forEach((r) => { delete r.value; });
  }
  return out;
};

module.exports = { build, PERIODS };
