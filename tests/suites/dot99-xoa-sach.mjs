/**
 * ĐỢT 99 — xoá giao dịch và xoá sạch. Chạy SAU CÙNG vì phá hết dữ liệu mẫu
 * (chỉ trên data/test.db, ảnh cũng ở thư mục riêng của DB thử).
 */
import { section, ok, get, post, raw } from '../lib.mjs';

export default async function run() {
  const dem = async () => {
    const d = await get('/backup');
    return Object.fromEntries(Object.entries(d).filter(([, v]) => Array.isArray(v)).map(([k, v]) => [k, v.length]));
  };
  section('ĐỢT 99 — xoá dữ liệu giao dịch');
  {
    const truoc = await dem();
    ok('thiếu chuỗi xác nhận thì không xoá', (await raw('POST', '/clear-transactions', {})).status === 400
      && (await dem()).sales === truoc.sales);
    const out = await post('/clear-transactions', { confirm: 'XOA-DU-LIEU' });
    const sau = await dem();
    ok('có bản sao lưu trước khi xoá', !!out.safety_backup);
    ok('chứng từ, sổ quỹ, thẻ kho trống hết',
      ['sales', 'sale_items', 'purchases', 'cash_transactions', 'stock_moves', 'stock'].every((t) => !sau[t]));
    ok('danh mục còn nguyên', ['products', 'customers', 'suppliers', 'users'].every((t) => sau[t] === truoc[t]));
    const no = await get('/customers');
    ok('danh sách khách vẫn mở được', no.length > 0);
    ok('Tổng quan mở được khi chưa có chứng từ', (await get('/dashboard')).summary.revenue === 0);
    const r = await post(`/backups/${out.safety_backup}/restore`, { confirm: 'KHOI-PHUC' });
    ok('lấy lại được từ bản sao lưu đó', r.ok && (await dem()).sales === truoc.sales);
  }
  section('ĐỢT 99 — xoá sạch về máy mới');
  {
    ok('thiếu chuỗi xác nhận thì không xoá', (await raw('POST', '/reset-all', {})).status === 400);
    await post('/reset-all', { confirm: 'XOA-TAT-CA' });
    const sau = await dem();
    ok('hàng, khách, chứng từ trống hết', ['products', 'customers', 'suppliers', 'sales', 'employees'].every((t) => !sau[t]));
    ok('vẫn đăng nhập được, có sẵn kho và quỹ', (await get('/me')).user?.role === 'owner'
      && (await get('/warehouses')).length === 1 && (await get('/cash/accounts')).length === 1);
    ok('loại thu chi có sẵn ngay, khỏi khởi động lại', Object.values(await get('/cash/categories')).flat().length > 5);
    const wh = (await get('/warehouses'))[0].id;
    const p = await post('/products', { name: 'Món đầu tiên', base_unit: 'cái', cost_price: 1000, retail_price: 2000, track_stock: true,
      units: [{ unit_name: 'cái', factor: 1, is_base: true, price: 2000 }] });
    await post('/stock/adjust', { product_id: p.id, warehouse_id: wh, new_qty: 5 });
    const unit = (await get(`/products/${p.id}`)).units[0];
    const s = await post('/sales', { warehouse_id: wh, payment_method: 'cash', paid: 2000, received: 2000,
      items: [{ product_id: p.id, unit_id: unit.id, unit_name: unit.unit_name, factor: 1, qty: 1, price: 2000 }] });
    ok('bán được ngay sau khi xoá sạch', s.total === 2000);
  }
}
