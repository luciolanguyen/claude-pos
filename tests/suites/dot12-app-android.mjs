/**
 * ĐỢT 12 — app Android "Thạnh Hoà POS" (16/11/2026).
 *
 * App là vỏ WebView mở giao diện của máy chủ; máy chủ chỉ thêm đường tải app
 * /thanh-hoa-pos.apk (không cần đăng nhập — điện thoại chưa có app thì chưa
 * đăng nhập được) và khối "cài app" trên trang /dien-thoai.
 */
import fs from 'node:fs';
import path from 'node:path';
import { section, ok, BASE, ROOT } from '../lib.mjs';

export default async function run() {
  const ORIGIN = BASE.replace(/\/api$/, '');
  const apk = path.join(ROOT, 'data', 'android', 'thanh-hoa-pos.apk');

  section('ĐỢT 12 — tải app Android');
  {
    const r = await fetch(`${ORIGIN}/thanh-hoa-pos.apk`);
    if (fs.existsSync(apk)) {
      const buf = Buffer.from(await r.arrayBuffer());
      ok('có app thì tải được, không cần đăng nhập', r.status === 200, String(r.status));
      ok('đúng kiểu file cài Android', r.headers.get('content-type') === 'application/vnd.android.package-archive');
      ok('đúng nguyên file đã dựng', buf.length === fs.statSync(apk).size && buf.subarray(0, 2).toString() === 'PK');
    } else {
      ok('chưa dựng app thì báo cách dựng', r.status === 404 && (await r.text()).includes('build-apk'));
    }
  }

  section('ĐỢT 12 — trang /dien-thoai');
  {
    /* Máy chủ thử tắt HTTPS: app không dùng được (cần https cho camera và
       chứng chỉ tiệm), nên không được mời cài app */
    const html = await (await fetch(`${ORIGIN}/dien-thoai`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14) Chrome/120' },
    })).text();
    ok('HTTPS tắt thì không mời cài app', !html.includes('Tải app Android'));
    ok('vẫn báo máy chủ chưa bật HTTPS', html.includes('chưa bật HTTPS'));
  }
}
