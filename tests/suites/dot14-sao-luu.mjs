/** ĐỢT 14 — sao lưu tự động, khôi phục an toàn, chống gửi trùng (soát mã 28/12/2026, nhóm C). */
import fs from 'node:fs';
import path from 'node:path';
import { section, ok, get, post, raw, authAs, ROOT, BASE } from '../lib.mjs';

const DIR = path.join(ROOT, 'data', 'backups-test');

export default async function run() {
  const count = async (t) => (await get('/system-info')).counts[t];

  section('ĐỢT 14 — sao lưu tự động');
  {
    const b = await get('/backups');
    ok('bật máy là có bản sao lưu của hôm nay', b.rows.some((x) => x.kind === 'ngay') && !b.last_error, b.rows[0]?.name);
    ok('bản thử nằm ở thư mục riêng, không lẫn với của tiệm', path.resolve(b.dir) === DIR);
    ok('thu ngân không xem được danh sách sao lưu', (await raw('GET', '/backups', null, await authAs('thungan'))).status === 403);
    ok('không chui ra ngoài thư mục được', (await raw('GET', `/backups/${encodeURIComponent('../test.db')}`)).status === 404);
  }

  section('ĐỢT 14 — khôi phục');
  {
    const { name } = await post('/backups');
    const truoc = await count('customers');
    const moi = await post('/customers', { name: 'Khách sau sao lưu' });
    ok('gõ sai xác nhận thì không khôi phục', (await raw('POST', `/backups/${name}/restore`, { confirm: 'x' })).status === 400);
    const out = await post(`/backups/${name}/restore`, { confirm: 'KHOI-PHUC' });
    ok('khôi phục từ bản trên máy chủ: khách thêm sau không còn',
      (await count('customers')) === truoc && (await raw('GET', `/customers/${moi.id}`)).status === 404);
    ok('trước khi ghi đè có tự lưu một bản', (await get('/backups')).rows.some((x) => x.name === out.safety_backup));
    ok('người đang đăng nhập không đổi gì thì khỏi đăng nhập lại', (await get('/me')).user?.role === 'owner');

    const dump = await get('/backup');
    const hang = await count('products');
    const thieu = { ...dump };
    delete thieu.products;
    const r1 = await raw('POST', '/restore', thieu);
    ok('file thiếu bảng hàng hoá thì từ chối, dữ liệu còn nguyên', r1.status === 400 && (await count('products')) === hang, r1.body.error);
    const r2 = await raw('POST', '/restore', { ...dump, users: dump.users.map((u) => ({ ...u, role: 'cashier' })) });
    ok('file không có chủ tiệm nào thì từ chối', r2.status === 400);

    const cu = { ...dump, users: dump.users.map((u) => ({ ...u, password: '1234', cot_la: 1 })) };
    delete cu.loyalty_entries;
    const r3 = await post('/restore', cu);
    ok('file bản cũ (thiếu bảng mới, mật khẩu chữ thường, cột lạ) vẫn vào được và có cảnh báo',
      r3.ok && r3.warnings.some((w) => w.includes('loyalty_entries')));
    const sau = await get('/backup');
    ok('mật khẩu chữ thường trong file cũ được băm lại ngay', sau.users.every((u) => u.password.startsWith('scrypt$')));
    ok('vẫn đăng nhập được bằng mật khẩu cũ', !!(await authAs('chu')).Authorization);
  }

  section('ĐỢT 14 — chống gửi trùng');
  {
    const key = { 'x-idempotency-key': `thu-${Date.now()}` };
    const body = { name: `Gửi hai lần ${Date.now()}` };
    const n = await count('customers');
    const [a, b] = await Promise.all([raw('POST', '/customers', body, key), raw('POST', '/customers', body, key)]);
    const c = await raw('POST', '/customers', body, key);
    ok('ba lần cùng khoá chỉ ra một khách', (await count('customers')) === n + 1 && a.body.id === b.body.id && b.body.id === c.body.id);
    ok('cùng khoá mà nội dung khác thì báo', (await raw('POST', '/customers', { name: 'khác' }, key)).status === 409);
    const k2 = { 'x-idempotency-key': `loi-${Date.now()}` };
    const e1 = await raw('POST', '/customers', { name: '' }, k2);
    const e2 = await raw('POST', '/customers', { name: '' }, k2);
    ok('lần bị từ chối thì không nhớ lại', e1.status === 400 && e2.status === 400);
    const tn = await authAs('thungan');
    const d = await raw('POST', '/customers', body, { ...key, ...tn });
    ok('người khác dùng trùng khoá không lấy được kết quả của người này', d.body?.id !== a.body.id);
  }

  section('ĐỢT 14 — lỗi dữ liệu gửi lên');
  {
    const r = await fetch(`${BASE}/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{hỏng' });
    ok('JSON hỏng trả 400, không phải 500', r.status === 400);
  }
  ok('thư mục sao lưu thử có thật', fs.readdirSync(DIR).length > 0);
}
