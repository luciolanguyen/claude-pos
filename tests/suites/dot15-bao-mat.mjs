/** ĐỢT 15 — bảo mật và phân quyền ở máy chủ (soát mã 28/12/2026, nhóm B). */
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { section, ok, get, post, put, raw, authAs, code, BASE, ROOT } from '../lib.mjs';

export default async function run() {
  const db = new DatabaseSync(path.join(ROOT, 'data', 'test.db'), { readOnly: true });
  const q = (sql, ...p) => db.prepare(sql).get(...p);
  const wh = q('SELECT id FROM warehouses WHERE is_default = 1').id;
  const chu = q("SELECT * FROM users WHERE username = 'chu'");
  const tnId = q("SELECT id FROM users WHERE username = 'thungan'").id;
  const tn = await authAs('thungan');
  const quy = () => q("SELECT COALESCE(SUM(CASE direction WHEN 'in' THEN amount ELSE -amount END), 0) AS v FROM cash_live").v;

  section('ĐỢT 15 — chưa đăng nhập');
  {
    const la = async (p) => { const r = await fetch(BASE + p); return { status: r.status, body: await r.json().catch(() => null) }; };
    for (const p of ['/cash/accounts', '/system-info', '/warehouses', '/price-lists', '/pos/policy', '/customers', '/duong-la']) {
      ok(`${p} đòi đăng nhập`, (await la(p)).status === 401);
    }
    const u = await la('/users');
    ok('/users chỉ còn tên để bấm chọn', u.status === 200 && !('role' in u.body[0]) && !('phone' in u.body[0]) && !('has_pin' in u.body[0]));
    const s = await la('/settings');
    ok('/settings chỉ còn tên tiệm', s.status === 200 && !!s.body.store.name && !('invoice' in s.body) && !('phone' in s.body.store));
  }

  section('ĐỢT 15 — thu ngân xem');
  {
    const a = (await raw('GET', '/cash/accounts', null, tn)).body[0];
    ok('thấy tên quỹ, không thấy số dư', !!a.name && !('balance' in a) && !('today_in' in a));
    ok('không xem được thông tin hệ thống', (await raw('GET', '/system-info', null, tn)).status === 403);
  }

  section('ĐỢT 15 — mật khẩu, PIN, tài khoản');
  {
    ok('mật khẩu không còn lưu chữ thường', db.prepare('SELECT password FROM users').all().every((x) => x.password.startsWith('scrypt$')));
    await put(`/users/${chu.id}`, { pin: '9753' });
    const sau = q('SELECT * FROM users WHERE id = ?', chu.id);
    ok('PIN cũng băm; sửa riêng PIN không làm mất họ tên', sau.pin.startsWith('scrypt$') && sau.full_name === chu.full_name && sau.role === 'owner');
    ok('PIN đúng thì duyệt được', !!(await post('/auth/approve', { pin: '9753' }, tn)).token);
    ok('PIN trùng người khác vẫn bị chặn',
      (await raw('POST', '/users', { username: 'trung', full_name: 'Trùng PIN', role: 'manager', pin: '9753' })).status === 400);
    ok('không hạ quyền chủ tiệm cuối cùng', (await code(() => put(`/users/${chu.id}`, { role: 'cashier' }))) === 'LAST_OWNER');
    ok('không khoá chủ tiệm cuối cùng', (await code(() => put(`/users/${chu.id}`, { active: 0 }))) === 'LAST_OWNER');
    ok('vai trò lạ bị từ chối', (await raw('PUT', `/users/${tnId}`, { role: 'admin' })).status === 400);
  }

  section('ĐỢT 15 — thu ngân gửi số giả lên máy chủ');
  {
    const p = await post('/products', { name: `Hàng bảo mật ${Date.now()}`, base_unit: 'Cái', track_stock: 1, cost_price: 5000 });
    const pl = q('SELECT id FROM price_lists WHERE is_default = 1').id;
    const w = new DatabaseSync(path.join(ROOT, 'data', 'test.db'));
    const u = q('SELECT id, unit_name FROM product_units WHERE product_id = ?', p.id);
    w.prepare('DELETE FROM product_prices WHERE unit_id = ?').run(u.id);
    w.prepare('INSERT INTO product_prices(product_id, unit_id, price_list_id, price) VALUES(?, ?, ?, 10000)').run(p.id, u.id, pl);
    w.close();
    await post('/stock/adjust', { product_id: p.id, warehouse_id: wh, new_qty: 20 });
    const ton = () => q('SELECT qty FROM stock WHERE product_id = ? AND warehouse_id = ?', p.id, wh).qty;
    const line = (x = {}) => ({ product_id: p.id, unit_name: u.unit_name, factor: 1, qty: 1, price: 10000, name_snapshot: 'x', ...x });
    const ban = (items, x = {}) => raw('POST', '/sales', { warehouse_id: wh, items, payment_method: 'cash', paid: 10000, ...x }, tn);

    const q0 = quy();
    const s = await ban([line()], { cash_amount: 5000000, user_id: chu.id, ts: '2020-01-01 08:00:00' });
    ok('khai tiền mặt 5 triệu cho đơn 10.000: quỹ chỉ tăng 10.000', quy() === q0 + 10000);
    const hd = q('SELECT user_id, ts FROM sales WHERE id = ?', s.body.id);
    ok('hoá đơn ghi đúng người đang đăng nhập', hd.user_id === tnId);
    ok('thu ngân không lùi ngày được', !hd.ts.startsWith('2020'));
    ok('đơn vị không có thật bị chặn', (await ban([line({ unit_name: 'Bịa', price: 1 })])).body.code === 'BAD_UNIT');
    ok('bán giá 1 đồng phải có PIN', (await ban([line({ price: 1 })])).body.needs_approval === true);
    const t0 = ton();
    await ban([line({ factor: -5 })]);
    ok('hệ số quy đổi lấy từ danh mục, không lấy số gửi lên', ton() === t0 - 1, String(ton()));
    ok('giảm giá âm bị chặn', (await ban([line({ discount: -5000 })])).status === 400 && (await ban([line()], { discount: -5000 })).status === 400);
    ok('đơn giá âm bị chặn', (await ban([line({ price: -1 })])).status === 400);

    const tra = (price, x = {}) => raw('POST', '/sale-returns', {
      warehouse_id: wh, refund_method: 'cash', refunded: price, reason: 'thử', items: [line({ price })], ...x }, tn);
    ok('trả không hoá đơn đúng giá niêm yết thì được', (await tra(10000)).status === 200);
    const cao = await tra(9000000);
    ok('trả không hoá đơn giá 9 triệu phải có PIN', cao.body.needs_approval === true, cao.body.code);
    const { token } = await post('/auth/approve', { pin: '9753' }, tn);
    ok('có PIN thì lập được, phiếu ghi người duyệt', (await tra(12000, { approval_token: token })).status === 200
      && q('SELECT note FROM sale_returns ORDER BY id DESC LIMIT 1').note.includes('duyệt'));
    ok('một lần duyệt không dùng được hai lần', (await tra(12000, { approval_token: token })).body.needs_approval === true);

    const dat = (x) => raw('POST', '/orders', { customer_name: 'A', warehouse_id: wh, items: [line(x)] }, tn);
    ok('lập đơn đặt giá 1 đồng rồi giao: cũng phải có PIN', (await dat({ price: 1 })).body.needs_approval === true);
    ok('đơn đặt đúng giá thì được', (await dat()).status === 200);
    ok('đơn đặt không nhận đơn vị bịa', (await dat({ unit_name: 'Bịa' })).body.code === 'BAD_UNIT');
  }
  db.close();
}
