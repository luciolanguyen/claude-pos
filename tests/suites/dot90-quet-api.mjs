/**
 * ĐỢT 90 — quét MỌI đường API khai trong server/routes.
 *
 * Không kiểm nghiệp vụ, chỉ kiểm ba điều mà đường nào cũng phải đúng:
 *   1. dữ liệu thiếu hay mã không tồn tại thì báo lỗi tử tế, không được nổ (5xx);
 *   2. chưa đăng nhập thì không vào được, trừ danh sách công khai;
 *   3. xem danh sách bằng dữ liệu thật thì mở được.
 * Đường mới thêm vào tự được quét, không phải khai tay.
 *
 * Chạy GẦN CUỐI vì gửi bừa vào các đường ghi. Các lệnh xoá sạch / khôi phục có
 * chuỗi xác nhận riêng, kiểm ở dot99.
 */
import fs from 'node:fs';
import path from 'node:path';
import { section, ok, get, raw, post, put, ROOT, BASE } from '../lib.mjs';

const PUBLIC = ['POST /login', 'GET /users', 'GET /settings', 'GET /product-image'];

export default async function run() {
  /* Bài này tự đặt PIN cho chủ, không dựa vào bài khác đã chạy trước */
  const chuTiem = (await get('/users')).find((u) => u.id === 1);
  await put('/users/1', { full_name: chuTiem.full_name, role: chuTiem.role, phone: chuTiem.phone, active: 1, pin: '2468' });
  const dir = path.join(ROOT, 'server', 'routes');
  const routes = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const m of src.matchAll(/^r\.(get|post|put|delete)\(\s*'([^']+)'/gm)) {
      routes.push({ method: m[1].toUpperCase(), path: m[2], file: f });
    }
  }
  const fill = (p, id) => p.replace(/:(\w+)\??/g, (_, k) => (/date/i.test(k) ? '2020-01-01' : /name|file/i.test(k) ? 'khong-co.jpg' : id));

  await put('/settings', { pos: { ...(await get('/settings')).pos, require_login: true } });
  const token = async () => ({ 'x-payroll-token': (await post('/payroll/unlock', { pin: '2468' })).token });

  section(`ĐỢT 90 — quét ${routes.length} đường API`);
  ok('đọc được danh sách đường API', routes.length > 250, String(routes.length));

  const lo = [];
  for (const r of routes) {
    const res = await fetch(BASE + fill(r.path, '1'), {
      method: r.method, headers: { 'Content-Type': 'application/json' },
      body: r.method === 'GET' ? undefined : '{}',
    });
    await res.arrayBuffer();
    const isPublic = PUBLIC.some((x) => { const [m, p] = x.split(' '); return m === r.method && r.path.startsWith(p); });
    if (!isPublic && res.status !== 401) lo.push(`${r.method} ${r.path} → ${res.status}`);
  }
  ok('chưa đăng nhập thì mọi đường đều chặn (401)', lo.length === 0, lo.slice(0, 8).join(' | '));

  let P = await token();
  const no = [];
  for (const r of routes.filter((x) => x.method === 'GET')) {
    for (const id of ['1', '999999', 'abc']) {
      const res = await raw('GET', fill(r.path, id), null, P);
      if (res.status >= 500) no.push(`${r.path} (${id}) → ${res.body?.error || res.status}`);
      if (!r.path.includes(':')) break;
    }
  }
  ok('không đường xem nào nổ', no.length === 0, no.slice(0, 8).join(' | '));

  const hong = [];
  const body = [{}, { items: 'x', rows: 'x', ids: 'x', amount: 'x', qty: 'x' }, { items: [null], rows: [null], ids: [null] }];
  for (const r of routes.filter((x) => x.method !== 'GET')) {
    if (r.path === '/logout') continue;
    for (const b of body) {
      const res = await raw(r.method, fill(r.path, '999999'), b, P);
      if (res.status >= 500) hong.push(`${r.method} ${r.path} ${JSON.stringify(b)} → ${res.body?.error || res.status}`);
      if (r.path.startsWith('/payroll') && res.body?.code === 'PAYROLL_LOCKED') P = await token();
    }
  }
  ok('không đường ghi nào nổ khi gửi thiếu / gửi bậy', hong.length === 0, `${hong.length}: ${hong.slice(0, 40).join('\n        ')}`);
  ok('quét xong máy chủ vẫn sống', (await get('/me')).user?.role === 'owner');
}
