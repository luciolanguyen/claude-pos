/**
 * ĐỢT 13 — huỷ chứng từ, kiểm kê, công nợ sửa chữa (soát mã 28/12/2026, nhóm A).
 * Mỗi mục dưới đây là một lỗi lệch tiền / lệch kho đã tái hiện được trước khi sửa.
 */
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { section, ok, get, post, put, code, money, ROOT } from '../lib.mjs';

export const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

export default async function run() {
  const db = new DatabaseSync(path.join(ROOT, 'data', 'test.db'), { readOnly: true });
  const q = (sql, ...p) => db.prepare(sql).get(...p);
  const wh = q('SELECT id FROM warehouses WHERE is_default = 1').id;
  const sup = q('SELECT id FROM suppliers LIMIT 1').id;
  const ton = (id, w = wh) => q('SELECT qty FROM stock WHERE product_id = ? AND warehouse_id = ?', id, w)?.qty ?? 0;
  const von = (id) => q('SELECT cost_price AS c FROM products WHERE id = ?', id).c;
  const quy = (type) => q(`SELECT COALESCE(SUM(CASE direction WHEN 'in' THEN amount ELSE -amount END), 0) AS v
    FROM cash_live c JOIN cash_accounts a ON a.id = c.account_id ${type ? 'WHERE a.type = ?' : ''}`, ...(type ? [type] : [])).v;
  let seq = 0;
  const hang = async (n, gia = 5000) => {
    const p = await post('/products', {
      name: `Hàng huỷ ${++seq} ${Date.now()}`, base_unit: 'Cái', track_stock: 1, cost_price: gia, cost_method: 'average',
    });
    const u = q('SELECT id, unit_name FROM product_units WHERE product_id = ?', p.id);
    const line = (qty, price = 10000) => ({
      product_id: p.id, unit_id: u.id, unit_name: u.unit_name, factor: 1, qty, price, name_snapshot: 'x' });
    const nhap = n ? await post('/purchases', { supplier_id: sup, warehouse_id: wh, paid: n * gia, items: [line(n, gia)] }) : null;
    return { id: p.id, line, nhap };
  };
  const ban = (items, x = {}) => post('/sales', { warehouse_id: wh, items, payment_method: 'cash', paid: 1e9, ...x });
  const dong = (saleId) => q('SELECT id FROM sale_items WHERE sale_id = ?', saleId).id;

  section('ĐỢT 13 — huỷ hoá đơn');
  {
    const p = await hang(10);
    const s = await ban([p.line(4)]);
    await post('/sale-returns', { sale_id: s.id, items: [{ sale_item_id: dong(s.id), qty: 1 }], refund_method: 'cash', refunded: 10000 });
    const truoc = quy();
    ok('đã có phiếu trả hàng thì không huỷ được', (await code(() => post(`/sales/${s.id}/cancel`, {}))) === 'HAS_RETURN');
    ok('tồn và quỹ không bị đụng', ton(p.id) === 7 && quy() === truoc, `tồn ${ton(p.id)}`);

    const s2 = await ban([p.line(5)]);
    const th = await post('/sale-returns', { sale_id: s2.id, items: [{ sale_item_id: dong(s2.id), qty: 5 }], refund_method: 'voucher' });
    const q0 = quy();
    const s3 = await ban([p.line(5)], { paid: 0, voucher_code: th.voucher.code, voucher_amount: 50000 });
    ok('dùng hết phiếu đổi hàng', (await get(`/vouchers/${th.voucher.code}`)).balance === 0);
    await post(`/sales/${s3.id}/cancel`, {});
    const v = await get(`/vouchers/${th.voucher.code}`);
    ok('huỷ đơn trả bằng phiếu: không chi tiền mặt, phiếu dùng lại được', quy() === q0 && v.balance === 50000 && v.usable);

    const bank = quy('bank'); const cash = quy('cash');
    const s4 = await ban([p.line(1)], { payment_method: 'transfer' });
    ok('chuyển khoản vào quỹ ngân hàng', quy('bank') === bank + 10000);
    await post(`/sales/${s4.id}/cancel`, {});
    ok('huỷ thì hoàn đúng quỹ ngân hàng, không trừ tiền mặt', quy('bank') === bank && quy('cash') === cash);

    const s5 = await ban([p.line(2)]);
    const doi = await post('/sale-exchanges', {
      sale_id: s5.id, warehouse_id: wh, return_items: [{ sale_item_id: dong(s5.id), qty: 1 }], new_items: [p.line(1)],
    });
    ok('hoá đơn sinh từ đổi hàng thì không huỷ được', (await code(() => post(`/sales/${doi.sale_id}/cancel`, {}))) === 'EXCHANGE_SALE');
  }

  section('ĐỢT 13 — huỷ hoá đơn giao từ đơn đặt hàng');
  {
    const p = await hang(10);
    const q0 = quy();
    const o = await post('/orders', { customer_name: 'Khách đặt', warehouse_id: wh, items: [p.line(2)], deposit: 15000 });
    const item = q('SELECT id FROM sale_order_items WHERE order_id = ?', o.id).id;
    const g = await post(`/orders/${o.id}/deliver`, { items: [{ item_id: item, qty: 2 }], mode: 'pickup', paid: 5000 });
    await post(`/sales/${g.sale_id}/cancel`, {});
    const don = q('SELECT status, deposit, deposit_used FROM sale_orders WHERE id = ?', o.id);
    ok('đơn mở lại, cọc trả về cho đơn', don.status === 'open' && don.deposit === 15000 && don.deposit_used === 0, JSON.stringify(don));
    ok('chỉ hoàn phần khách trả thêm lúc nhận', quy() === q0 + 15000 && ton(p.id) === 10);
    ok('dòng đơn về chưa giao', q('SELECT delivered_qty AS d FROM sale_order_items WHERE id = ?', item).d === 0);
    const g1 = await post(`/orders/${o.id}/deliver`, { items: [{ item_id: item, qty: 1 }], mode: 'pickup', paid: 0 });
    await post(`/orders/${o.id}/cancel`, { refund: 5000, reason: 'thử' });
    await post(`/sales/${g1.sale_id}/cancel`, {});
    ok('đơn đã huỷ rồi thì hoàn luôn phần cọc cho khách', quy() === q0, money(quy() - q0));
  }

  section('ĐỢT 13 — huỷ phiếu nhập');
  {
    const p = await hang(10, 5000);
    const n2 = await post('/purchases', { supplier_id: sup, warehouse_id: wh, paid: 0, items: [p.line(10, 15000)] });
    ok('nhập thêm giá cao: giá vốn bình quân 10.000', von(p.id) === 10000);
    await post(`/purchases/${n2.id}/cancel`, {});
    ok('huỷ thì giá vốn về 5.000', von(p.id) === 5000, money(von(p.id)));
    const d = await get(`/purchases/${p.nhap.id}`);
    await post('/purchase-returns', { purchase_id: p.nhap.id, items: [{ purchase_item_id: d.items[0].id, qty: 4 }], received: true, refunded: 20000 });
    ok('đã trả NCC một phần thì không huỷ được', (await code(() => post(`/purchases/${p.nhap.id}/cancel`, {}))) === 'HAS_RETURN');
    ok('tồn còn đúng 6', ton(p.id) === 6);
  }

  section('ĐỢT 13 — tồn kho');
  {
    const p = await hang(5);
    ok('hai dòng cùng món cộng lại vượt tồn thì chặn', (await code(() => ban([p.line(4), p.line(4)]))) === 'INSUFFICIENT_STOCK');
    ok('hai dòng vừa đủ tồn thì bán được', !!(await ban([p.line(3), p.line(2)])).id && ton(p.id) === 0);

    const l = await hang(1);
    for (const n of [0.1, 0.1, 0.1, 0.7]) await ban([l.line(n)]);
    ok('bán lẻ 0,1 nhiều lần hết hàng thì tồn đúng bằng 0', ton(l.id) === 0, String(ton(l.id)));

    const k = await hang(10);
    const kk = await post('/stock-takes', { warehouse_id: wh, items: [{ product_id: k.id, actual_qty: 9 }] });
    await ban([k.line(3)]);
    await post(`/stock-takes/${kk.id}/balance`, {});
    ok('đếm được 9 (máy 10), bán 3 rồi mới cân bằng: còn 6', ton(k.id) === 6, String(ton(k.id)));
    const k2 = await post('/stock-takes', { warehouse_id: wh, items: [{ product_id: k.id, actual_qty: 5 }] });
    await post('/stock/adjust', { product_id: k.id, warehouse_id: wh, new_qty: 5 });
    const cb = await post(`/stock-takes/${k2.id}/balance`, {});
    ok('món đã chỉnh tay sau khi đếm thì bỏ qua, có báo tên', ton(k.id) === 5 && cb.skipped.length === 1);

    const rq = await post('/requisitions', { warehouse_id: wh, items: [{ product_id: k.id, actual_qty: 4, buy_qty: 1 }] });
    const it = q('SELECT id FROM requisition_items WHERE requisition_id = ?', rq.id).id;
    await ban([k.line(1)]);
    await post(`/requisitions/${rq.id}/adjust`, { item_ids: [it] });
    ok('phiếu báo hết hàng: đếm 4 (máy 5), bán 1 rồi cập nhật kho: còn 3', ton(k.id) === 3, String(ton(k.id)));
    await post(`/requisitions/${rq.id}/adjust`, { item_ids: [it] });
    ok('bấm cập nhật kho lần nữa không trừ thêm', ton(k.id) === 3);
  }

  section('ĐỢT 13 — bảo hành');
  {
    const p = await hang(5);
    const moi = (x) => post('/warranty', { product_id: p.id, product_name: 'x', qty: 1, issue: 'hư', photos: [{ data: PNG }], ...x });
    const idOf = (t) => t.id ?? t.ids?.[0] ?? t.tickets?.[0]?.id;
    const t = idOf(await moi({ customer_name: 'B', customer_phone: '0911111111', ticket_type: 'warranty' }));
    await post(`/warranty/${t}/exchange`, { product_id: p.id, qty: 1, warranty_mode: 'inherit' });
    const loi = q('SELECT id FROM warehouses WHERE is_defect = 1').id;
    ok('đổi máy: kho bán 4, kho lỗi 1', ton(p.id) === 4 && ton(p.id, loi) === 1);
    await post(`/warranty/${t}/cancel`, {});
    ok('huỷ phiếu: máy mới về kho, máy lỗi ra khỏi kho lỗi', ton(p.id) === 5 && ton(p.id, loi) === 0);

    const kh = await post('/customers', { name: 'Khách sửa máy', phone: `09${Date.now().toString().slice(-8)}` });
    const t2 = idOf(await moi({ customer_id: kh.id, ticket_type: 'repair' }));
    await post(`/warranty/${t2}/deliver`, { labor_fee: 200000, paid: 50000 });
    ok('trả thiếu 150.000 thì vào công nợ khách', (await get(`/customers/${kh.id}`)).debt === 150000);
    const t3 = idOf(await moi({ customer_name: 'Vãng lai', customer_phone: '0933333333', ticket_type: 'repair' }));
    ok('khách không có hồ sơ mà trả thiếu thì báo, không để mất khoản nợ',
      (await code(() => post(`/warranty/${t3}/deliver`, { labor_fee: 200000, paid: 50000 }))) === 'DEBT_NEEDS_CUSTOMER');
  }
  db.close();
}
