/**
 * ĐỢT 16 — những lỗi tìm ra khi soát nốt phần báo cáo, hàng mua hộ, phiếu báo hết
 * hàng và lương (đợt rà soát toàn bộ mã nguồn).
 */
import { section, ok, get, post, put, code, raw, today } from '../lib.mjs';

const stamp = String(Date.now()).slice(-6);
const dayBefore = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return d.toLocaleDateString('sv-SE'); };

export default async function run() {
  /* Bài này tự đặt PIN cho chủ, không dựa vào bài khác đã chạy trước */
  const chuTiem = (await get('/users')).find((u) => u.id === 1);
  await put('/users/1', { full_name: chuTiem.full_name, role: chuTiem.role, phone: chuTiem.phone, active: 1, pin: '2468' });
  const whs = await get('/warehouses');
  const wh = (whs.find((w) => w.is_default) || whs[0]).id;
  const newProduct = async (name, units = []) => {
    const p = await post('/products', {
      name: `${name} ${stamp}`, base_unit: 'cái', cost_price: 1000, retail_price: 2000, track_stock: true,
      units: [{ unit_name: 'cái', factor: 1, is_base: true, price: 2000 }, ...units],
    });
    return get(`/products/${p.id}`);
  };

  section('ĐỢT 16 — hàng mua hộ: chốt kèm chi tiền là đã trả');
  {
    const chu = await post('/consign-partners', { name: `Chủ hàng ${stamp}`, phone: `08${stamp}11` });
    const sell = (amount) => post('/sales', {
      warehouse_id: wh, payment_method: 'cash', paid: amount, received: amount, items: [],
      consign_items: [{ name: `Mô tơ ${stamp}`, unit_name: 'cái', qty: 1, price: amount, partner_id: chu.id,
        commission_type: 'amount', commission_value: 0 }],
    });
    const owing = async () => (await get(`/consign-settlements?partner_id=${chu.id}`)).sums.owing;
    const statement = () => get(`/consign-statement?partner_id=${chu.id}&from=${dayBefore(1)}&to=${today()}`);

    await sell(300000);
    const [dot] = (await post('/consign-settlements', { partner_ids: [chu.id], pay: true })).settlements;
    ok('chốt và chi luôn thì hết nợ chủ hàng', dot.payout === 300000 && (await owing()) === 0, String(await owing()));
    ok('bấm trả lần nữa bị chặn', (await code(() => post(`/consign-settlements/${dot.id}/pay`, {}))) === 'ALREADY_PAID');
    const ct = await get(`/consign-settlements/${dot.id}`);
    ok('sổ trả tiền có đúng một lần trả', ct.payments.length === 1 && ct.payments[0].amount === 300000);

    await sell(200000);
    await post('/consign-settlements', { partner_ids: [chu.id], pay: false });
    ok('chốt mà chưa chi thì còn nợ', (await owing()) === 200000 && (await statement()).closing === 200000);
    await post(`/consign-partners/${chu.id}/pay`, { amount: 150000 });
    const st = await statement();
    ok('phiếu đối chiếu tính cả tiền trả gộp', st.paid === 450000 && st.closing === 50000, `${st.paid} / ${st.closing}`);
    ok('đối chiếu khớp với số còn nợ', st.closing === (await owing()));
  }

  section('ĐỢT 16 — phiếu báo hết hàng: số dự mua theo đơn vị cơ bản');
  {
    const p = await newProduct('Hàng thùng', [{ unit_name: 'thùng', factor: 100, price: 190000 }]);
    const thung = p.units.find((u) => u.factor === 100);
    await put(`/products/${p.id}`, { ...p, buy_unit_id: thung.id });
    const sup = await post('/suppliers', { name: `Mối ${stamp}` });
    const lap = async (qty) => {
      const rq = await post('/requisitions', { warehouse_id: wh,
        items: [{ product_id: p.id, buy_qty: qty, supplier_ids: [sup.id] }] });
      const out = await post(`/requisitions/${rq.id}/split`, {});
      return { rq, line: (await get(`/doc-drafts/${out.drafts[0].id}`)).payload.lines[0] };
    };
    const a = await lap(200);
    ok('báo 200 cái, mua theo thùng 100 → 2 thùng', a.line.qty === 2 && a.line.factor === 100, `${a.line.qty} ${a.line.unit_name}`);
    const b = await lap(150);
    ok('không chia chẵn thùng thì giữ 150 cái', b.line.qty === 150 && b.line.factor === 1, `${b.line.qty} ${b.line.unit_name}`);

    const s2 = await post('/suppliers', { name: `Mối hai ${stamp}` });
    const rq = await post('/requisitions', { warehouse_id: wh, items: [{ product_id: p.id, buy_qty: 0, supplier_ids: [sup.id] }] });
    const url = `/requisitions/${rq.id}/items/${rq.items[0].id}`;
    await put(url, { supplier_qty: { supplier_id: sup.id, buy_qty: 60 } });
    const it = (await put(url, { supplier_ids: [sup.id, s2.id] })).items[0];
    ok('chọn thêm mối không làm mất số đã chia', it.buy_qtys[sup.id] === 60);

    const all = await get('/requisitions?split_state=all&page_size=1');
    ok('lọc theo chặng: tổng số phiếu và trang khớp nhau', all.rows.length === 1 && all.total >= 2
      && all.rows.every((x) => x.split_state === 'all'), `${all.rows.length}/${all.total}`);
  }

  section('ĐỢT 16 — báo cáo xuất nhập tồn theo ngày');
  {
    const p = await newProduct('Hàng tồn');
    await post('/stock/adjust', { product_id: p.id, warehouse_id: wh, new_qty: 7 });
    const row = async (from, to) => (await get(`/reports/inventory?from=${from}&to=${to}`)).rows.find((x) => x.id === p.id);
    const nay = await row(today(), today());
    ok('hôm nay: đầu kỳ 0, cuối kỳ 7', nay.opening === 0 && nay.closing === 7);
    const qua = await row(dayBefore(5), dayBefore(1));
    ok('kỳ kết thúc hôm qua: cuối kỳ là 0, không phải tồn lúc này', qua.opening === 0 && qua.closing === 0, String(qua.closing));
  }

  section('ĐỢT 16 — sửa danh mục không làm mất thứ đang có');
  {
    const q = await post('/cash/accounts', { name: `Quỹ ${stamp}`, type: 'cash', opening_balance: 500000 });
    await put(`/cash/accounts/${q.id}`, { name: `Quỹ đổi tên ${stamp}` });
    ok('đổi tên quỹ không làm mất số dư đầu kỳ', (await get('/cash/accounts')).find((x) => x.id === q.id).balance === 500000);
    await put(`/warehouses/${wh}`, { name: whs.find((w) => w.id === wh).name, is_default: 0 });
    ok('luôn còn một kho mặc định', (await get('/warehouses')).filter((w) => w.is_default).length === 1);
    ok('chỉnh tồn mà thiếu số thì báo lỗi', (await raw('POST', '/stock/adjust', { product_id: 1, warehouse_id: wh })).status === 400);
    const p = await newProduct('Hàng nhiều mối');
    const m = await post('/suppliers', { name: `Mối giá ${stamp}` });
    await put(`/products/${p.id}/suppliers`, { suppliers: [{ supplier_id: m.id, is_primary: true }] });
    ok('khai mối cho mặt hàng', (await get(`/products/${p.id}/suppliers`)).length === 1);
  }

  section('ĐỢT 16 — sửa đơn đặt có hai dòng cùng món');
  {
    const p = await newProduct('Hàng hai dòng');
    const u = p.units.find((x) => x.factor === 1);
    const dong = (qty, price) => ({ product_id: p.id, name_snapshot: p.name, unit_id: u.id, unit_name: u.unit_name, factor: 1, qty, price });
    const don = await post('/orders', { warehouse_id: wh, customer_name: 'Khách thử', items: [dong(3, 2000), dong(5, 1900)] });
    const d1 = await get(`/orders/${don.id}`);
    await post(`/orders/${don.id}/supply`, { items: d1.items.map((i) => ({ item_id: i.id, po_qty: i.qty })) });
    await post('/stock/adjust', { product_id: p.id, warehouse_id: wh, new_qty: 50 });
    await post(`/orders/${don.id}/deliver`, { items: [{ item_id: d1.items[0].id, qty: 3 }, { item_id: d1.items[1].id, qty: 1 }], paid: 0 });
    await put(`/orders/${don.id}`, { customer_name: 'Khách thử', items: [dong(3, 2000), dong(6, 1900)] });
    const d2 = await get(`/orders/${don.id}`);
    ok('đã giao 4 thì sửa đơn vẫn là 4, chia đúng từng dòng', d2.items.map((i) => i.delivered_qty).join() === '3,1',
      d2.items.map((i) => i.delivered_qty).join());
    ok('sửa đơn không mất số đã đặt mối', d2.items.map((i) => i.po_qty).join() === '3,5', d2.items.map((i) => i.po_qty).join());
    ok('không hạ tổng xuống dưới số đã giao', (await raw('PUT', `/orders/${don.id}`, { customer_name: 'Khách thử', items: [dong(1, 2000), dong(2, 1900)] })).status === 400);
  }

  section('ĐỢT 16 — nhập hàng hoá từ Excel');
  {
    const nhap = (rows, mode = 'create', dry = false) => raw('POST', '/products/import', { rows, mode, warehouse_id: wh, dry_run: dry });
    const sku = `XL${stamp}`;
    const tim = async () => { const x = (await get(`/products?q=${sku}`)).rows.find((y) => y.sku === sku); return x && get(`/products/${x.id}`); };
    const moi = { _line: 2, sku, name: `Dây excel ${stamp}`, base_unit: 'Mét', cost_price: '12.500', price_retail: '20.000 đ',
      opening_qty: '12,5', barcode: `00${stamp}123`, big_unit: 'Cuộn', big_factor: 100, big_price: '1.900.000' };
    ok('một dòng hỏng thì không nhập dòng nào', (await nhap([moi, { _line: 3, name: 'Hỏng', cost_price: 'abc' }])).status === 422 && !(await tim()));
    ok('kiểm thử (dry run) không ghi gì', (await nhap([moi], 'create', true)).body.ok && !(await tim()));
    ok('nhập thật được một món', (await nhap([moi])).body.created === 1);
    const ton = (x) => x.stock.reduce((s, y) => s + y.qty, 0);
    const a = await tim();
    ok('đọc đúng số kiểu Việt và giữ số 0 đầu mã vạch', a.cost_price === 12500 && ton(a) === 12.5 && a.barcode === moi.barcode
      && a.units.some((x) => x.unit_name === 'Cuộn' && x.factor === 100), `${a.cost_price} / ${ton(a)} / ${a.barcode}`);
    ok('nhập lại cùng file: bỏ qua, tồn không cộng dồn', (await nhap([moi])).body.skipped === 1 && ton(await tim()) === 12.5);

    const trung = await nhap([{ _line: 2, sku, name: moi.name, big_unit: 'Mét', big_factor: 50 }], 'update');
    ok('đơn vị lớn trùng đơn vị cơ bản đang có thì chặn', trung.status === 422
      && (await tim()).units.find((x) => x.unit_name === 'Mét').factor === 1);
    ok('hai dòng cùng trỏ một món thì chặn', (await nhap([
      { _line: 2, sku, name: 'Tên mới' }, { _line: 3, name: moi.name }], 'update')).status === 422);
    const cn = await nhap([{ _line: 2, sku, name: moi.name, price_retail: 21000, cost_price: 1, big_unit: 'cuộn', big_factor: 100 }], 'update');
    const b = await tim();
    ok('cập nhật: ô không có thì giữ nguyên, giá vốn không đổi và có báo', cn.body.updated === 1 && b.cost_price === 12500
      && b.barcode === moi.barcode && cn.body.warnings.some((w) => w.warning.includes('giá vốn')));
    ok('"cuộn" và "Cuộn" là một đơn vị', b.units.length === 2, b.units.map((x) => x.unit_name).join());
    ok('mã bị Excel đổi dạng khoa học thì chặn', (await nhap([{ _line: 2, sku: '8.28E+09', name: 'X' }])).status === 422);
  }

  section('ĐỢT 16 — thưởng Tết bù sau Tết không chi được hai lần');
  {
    const cu = (await get('/settings')).pos;
    await put('/settings', { pos: { ...cu, require_login: true } });
    const P = { 'x-payroll-token': (await post('/payroll/unlock', { pin: '2468' })).token };
    const y = (await get('/payroll/meta', P)).lunar_year - 1;
    const emp = await post('/payroll/employees', { full_name: `Người ${stamp}`, pay_mode: 'monthly',
      monthly_wage: 6000000, hours_per_day: 10, start_date: '2024-01-05' }, P);
    await post(`/payroll/employees/${emp.id}/tet`, { year: y, amount: 1000000, merged: true }, P);
    const lan2 = await raw('POST', `/payroll/employees/${emp.id}/tet`, { year: y, amount: 1000000, merged: true }, P);
    ok('thưởng năm trước rồi thì lần hai bị chặn', lan2.body?.code === 'ALREADY_DECIDED', lan2.body?.error);
    ok('năm nay vẫn thưởng được', !(await get(`/payroll/employees/${emp.id}/tet?year=${y + 1}`, P)).given);
    await put('/settings', { pos: cu });
  }
}
