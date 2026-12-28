import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { issueToken, can, isLoginRequired } from '../guard.js';
import { seedCategories } from './cash.js';
import { ROLE_LABEL } from '../permissions.js';
import { hashSecret, verifySecret, isHashed } from '../passwords.js';
import { backupNow, listBackups, backupPath, BACKUP_DIR, state as backupState } from '../backup.js';
import { all, get, run, tx, getSettings, setSetting, DB_FILE, db, WARRANTY_DIR, PRODUCT_DIR, PAYROLL_DIR, ensureBarcodeRegistry,
  hashPlainSecrets, logActivity } from '../db.js';

const r = Router();

/* =========================== THIẾT LẬP ============================= */

r.get('/settings', (req, res) => {
  const s = getSettings();
  if (!isLoginRequired() || req.user) return res.json(s);
  /* Chưa đăng nhập: chỉ đủ để vẽ màn hình đăng nhập */
  return res.json({
    store: { name: s.store?.name, slogan: s.store?.slogan }, theme: s.theme, pos: { skip_login: false },
  });
});

r.put('/settings', (req, res) => {
  const body = req.body || {};
  tx(() => {
    for (const [k, v] of Object.entries(body)) setSetting(k, v);
  });
  res.json(getSettings());
});

/* ========================== NGƯỜI DÙNG ============================= */

/**
 * Soát mã PIN gửi lên khi thêm / sửa người dùng.
 *   undefined -> không đổi;  rỗng -> xoá PIN;  còn lại -> 4-8 chữ số, không trùng.
 *
 * Không cho trùng PIN giữa hai người: mã PIN còn dùng để biết AI là người
 * duyệt. Hai người chung một mã thì sổ ghi "đã duyệt" mà không biết ai.
 */
function normPin(pin, userId) {
  if (pin === undefined) return undefined;
  const p = String(pin ?? '').trim();
  if (!p) return null;
  if (!/^\d{4,8}$/.test(p)) {
    throw Object.assign(new Error('Mã PIN phải là từ 4 đến 8 chữ số.'), { status: 400 });
  }
  if (all("SELECT pin FROM users WHERE pin <> '' AND id <> ?", [Number(userId) || 0])
    .some((u) => verifySecret(p, u.pin))) {
    throw Object.assign(new Error(
      'Mã PIN này đã có người khác dùng. Mỗi người một mã, để còn biết ai là người duyệt.'),
    { status: 400 });
  }
  return hashSecret(p);
}

/* Không bao giờ trả mã PIN ra ngoài. Người chưa đăng nhập chỉ thấy tên để bấm chọn;
   có hay chưa có PIN thì chỉ người quản thiết lập biết. */
r.get('/users', (req, res) => {
  const rows = all(`SELECT id, username, full_name, role, phone, active, created_at,
                           (pin IS NOT NULL AND pin <> '') AS has_pin
                    FROM users ORDER BY id`);
  if (can(req, 'settings.manage')) return res.json(rows);
  if (!req.user) {
    return res.json(rows.filter((u) => u.active)
      .map(({ id, username, full_name, active }) => ({ id, username, full_name, active })));
  }
  return res.json(rows.map(({ id, username, full_name, role, phone, active }) => (
    { id, username, full_name, role, phone, active })));
});

const ownerCount = () => get("SELECT COUNT(*) AS n FROM users WHERE role = 'owner' AND active = 1").n;
const LAST_OWNER = 'Phải còn ít nhất một tài khoản Chủ cửa hàng đang dùng.';

r.post('/users', (req, res) => {
  const b = req.body;
  if (!b.username?.trim() || !b.full_name?.trim()) {
    return res.status(400).json({ error: 'Thiếu tên đăng nhập hoặc họ tên' });
  }
  if (get('SELECT id FROM users WHERE username = ?', [b.username.trim()])) {
    return res.status(400).json({ error: 'Tên đăng nhập đã tồn tại' });
  }
  if (b.role && !ROLE_LABEL[b.role]) return res.status(400).json({ error: 'Vai trò không hợp lệ' });
  let pin;
  try { pin = normPin(b.pin, 0); } catch (e) { return res.status(400).json({ error: e.message }); }
  const info = run(
    'INSERT INTO users(username, password, full_name, role, phone, pin) VALUES(?, ?, ?, ?, ?, ?)',
    [b.username.trim(), hashSecret(b.password || '1234'), b.full_name.trim(), b.role || 'cashier', b.phone || null,
      pin ?? null]);
  res.json(get(`SELECT id, username, full_name, role, phone, active,
                       (pin IS NOT NULL AND pin <> '') AS has_pin FROM users WHERE id = ?`,
    [Number(info.lastInsertRowid)]));
});

r.put('/users/:id', (req, res) => {
  const cur = get('SELECT * FROM users WHERE id = ?', [req.params.id]);
  if (!cur) return res.status(404).json({ error: 'Không tìm thấy người dùng này' });
  const b = { ...cur, password: undefined, pin: undefined, ...req.body };
  if (!String(b.full_name || '').trim()) return res.status(400).json({ error: 'Thiếu họ tên' });
  if (!ROLE_LABEL[b.role]) return res.status(400).json({ error: 'Vai trò không hợp lệ' });
  const active = Number(b.active) === 0 ? 0 : 1;
  if (cur.role === 'owner' && cur.active && (b.role !== 'owner' || !active) && ownerCount() <= 1) {
    return res.status(400).json({ error: LAST_OWNER, code: 'LAST_OWNER' });
  }
  let pin;
  try { pin = normPin(b.pin, cur.id); } catch (e) { return res.status(400).json({ error: e.message }); }
  tx(() => {
    /* Đổi mật khẩu, đổi vai trò hay khoá tài khoản: mã đăng nhập cũ của người
       đó trên mọi máy hết hiệu lực ngay — thu ngân bị cho nghỉ không thể giữ
       máy đã đăng nhập sẵn mà làm tiếp. */
    if (b.password || b.role !== cur.role || (!active && cur.active)) {
      run('UPDATE users SET token_ver = token_ver + 1 WHERE id = ?', [cur.id]);
    }
    if (pin !== undefined) run('UPDATE users SET pin = ? WHERE id = ?', [pin, cur.id]);
    if (b.password) run('UPDATE users SET password = ? WHERE id = ?', [hashSecret(b.password), cur.id]);
    run('UPDATE users SET full_name = ?, role = ?, phone = ?, active = ? WHERE id = ?',
      [String(b.full_name).trim(), b.role, b.phone || null, active, cur.id]);
  });
  res.json(get(`SELECT id, username, full_name, role, phone, active,
                       (pin IS NOT NULL AND pin <> '') AS has_pin FROM users WHERE id = ?`, [cur.id]));
});

r.delete('/users/:id', (req, res) => {
  const u = get('SELECT role, active FROM users WHERE id = ?', [req.params.id]);
  if (u?.role === 'owner' && u.active && ownerCount() <= 1) {
    return res.status(400).json({ error: LAST_OWNER, code: 'LAST_OWNER' });
  }
  run('UPDATE users SET active = 0, token_ver = token_ver + 1 WHERE id = ?', [req.params.id]);
  res.json({ ok: true });
});

/* Gõ mò mật khẩu: một máy sai 8 lần trong 5 phút với cùng một tài khoản thì
   khoá tài khoản đó trên máy đó 5 phút. Mật khẩu tiệm hay ngắn (1234...),
   không chặn thì một vòng lặp vài giây là dò ra. Khoá theo cả máy lẫn tên để
   một người gõ sai không làm cả quầy (chung một máy) không vào được. */
const loginFails = new Map();          // "ip|tên" -> { n, until, first }
const FAIL_MAX = 8;
const FAIL_WINDOW = 5 * 60 * 1000;

/** Đăng nhập: đúng mật khẩu thì cấp mã có chữ ký (server/auth-token.js). */
r.post('/login', (req, res) => {
  const { username, password } = req.body || {};
  const key = `${req.ip || req.socket?.remoteAddress || '?'}|${String(username || '').trim().toLowerCase()}`;
  const now = Date.now();
  const f = loginFails.get(key);
  if (f && f.until > now) {
    const min = Math.ceil((f.until - now) / 60000);
    return res.status(429).json({
      error: `Sai mật khẩu nhiều lần. Đợi ${min} phút rồi thử lại.`, code: 'LOGIN_LOCKED',
    });
  }
  const u = get('SELECT * FROM users WHERE username = ? AND active = 1', [String(username || '')]);
  if (!u || !verifySecret(password, u.password)) {
    const cur = f && now - f.first < FAIL_WINDOW ? f : { n: 0, first: now, until: 0 };
    cur.n += 1;
    if (cur.n >= FAIL_MAX) { cur.until = now + FAIL_WINDOW; cur.n = 0; cur.first = now; }
    loginFails.set(key, cur);
    return res.status(401).json({ error: 'Sai tên đăng nhập hoặc mật khẩu' });
  }
  loginFails.delete(key);
  res.json({
    id: u.id, username: u.username, full_name: u.full_name, role: u.role, token: issueToken(u),
  });
});

/* ======================= NHẬT KÝ HOẠT ĐỘNG ========================= */

r.get('/activity', (req, res) => {
  res.json(all('SELECT * FROM activity_log ORDER BY id DESC LIMIT 300'));
});

/* ==================== SAO LƯU / KHÔI PHỤC ========================== */

const TABLES = [
  'settings', 'users', 'categories', 'price_lists', 'warehouses', 'products', 'product_units',
  'product_prices', 'suppliers', 'customers', 'stock', 'stock_moves', 'purchases',
  'purchase_items', 'purchase_returns', 'purchase_return_items', 'sales', 'sale_items',
  'sale_returns', 'sale_return_items', 'cash_accounts', 'cash_transactions',
  'stock_takes', 'stock_take_items', 'stock_transfers', 'stock_transfer_items', 'activity_log',
  'carriers', 'product_boms', 'productions', 'production_items', 'draft_sales',
  'warranty_tickets', 'warranty_photos', 'warranty_logs', 'warranty_parts',
  'sale_orders', 'sale_order_items', 'sale_order_deliveries', 'sale_order_deposits',
  /* Đợt 12 — trước đây quên khai nên sao lưu rồi phục hồi là mất sạch */
  'product_suppliers', 'requisitions', 'requisition_items', 'requisition_item_suppliers',
  'doc_drafts',
  /* Đợt 13 */
  'debt_allocations', 'vouchers', 'voucher_uses',
  /* Đợt 14 */
  'supplier_phones', 'supplier_bank_accounts', 'purchase_custom_items', 'purchase_return_custom_items',
  'warranty_custom_parts', 'warranty_fees',
  /* Đợt 15 */
  'product_images', 'pos_featured',
  /* Đợt 16 */
  'pos_featured_sets',
  /* Đợt 17 */
  'product_price_tiers',
  /* Đợt 18 */
  'customer_product_notes', 'consign_partners', 'consign_settlements', 'consign_payments',
  'sale_consign_items',
  /* Plan 31 đợt 6 — phiếu tiếp nhận gom nhiều món, bảo hành theo bộ phận */
  'warranty_batches', 'product_warranty_parts', 'sale_item_warranty_parts',
  /* Plan 31 đợt 7 — điều chỉnh công nợ, mốc chốt công nợ */
  'debt_adjustments', 'debt_closings',
  /* Plan 30 — bộ đếm và sổ đăng ký mã vạch. Là DANH MỤC: xoá dữ liệu giao dịch
     KHÔNG được xoá hai bảng này, kẻo mã cũ bị cấp lại cho hàng mới */
  'barcode_counter', 'barcodes',
  /* Danh mục loại thu / chi của sổ quỹ — là DANH MỤC, xoá giao dịch không được xoá */
  'cash_categories',
  /* Plan 28 — lương nhân viên. Thứ tự: bảng cha trước bảng con, vì khôi phục
     chèn theo thứ tự này còn xoá thì đi ngược lại */
  'employees', 'payroll_settlements', 'payroll_cycles', 'payroll_entries', 'payroll_photos',
  'payroll_closed_days', 'payroll_awards',
  /* Chấm công hằng ngày (yêu cầu 28/09, phần III) — là chứng từ, có sao lưu */
  'payroll_attendance',
  /* Sổ điểm tích luỹ (yêu cầu 28/09, mục IV.1) — điểm là tiền, phải có trong sao lưu */
  'loyalty_entries',
];

/** Xuất toàn bộ dữ liệu ra một file JSON. */
r.get('/backup', (req, res) => {
  const dump = { _meta: { app: 'thanh-hoa-pos', version: 1, exported_at: new Date().toISOString() } };
  for (const t of TABLES) dump[t] = all(`SELECT * FROM ${t}`);
  const stamp = new Date().toLocaleDateString('sv-SE').replace(/-/g, '');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="saoluu-pos-${stamp}.json"`);
  res.send(JSON.stringify(dump, null, 2));
});

/* Thiếu một trong các bảng này thì không phải file sao lưu nguyên vẹn. Trước đây
   vẫn báo "thành công" trong khi hàng hoá, hoá đơn đã bị xoá sạch. */
const CORE_TABLES = ['settings', 'users', 'warehouses', 'price_lists', 'products', 'product_units',
  'product_prices', 'suppliers', 'customers', 'stock', 'stock_moves', 'purchases', 'purchase_items',
  'sales', 'sale_items', 'cash_accounts', 'cash_transactions'];

/** Sao lưu ngay trước việc không quay lại được. Không lưu được thì KHÔNG làm tiếp. */
function snapshotFirst() {
  try { return backupNow('truoc'); } catch (e) {
    throw Object.assign(new Error(`Không tạo được bản sao lưu an toàn nên chưa làm gì cả: ${e.message}`), { status: 500 });
  }
}

/** Ghi đè toàn bộ dữ liệu bằng một bản sao lưu { bảng: [dòng] }. */
function restoreDump(dump) {
  const bad = (m) => Object.assign(new Error(m), { status: 400 });
  const miss = CORE_TABLES.filter((t) => !Array.isArray(dump[t]));
  if (miss.length) throw bad(`File sao lưu thiếu dữ liệu (${miss.join(', ')}). Chưa thay đổi gì.`);
  if (!dump.users.some((u) => u.role === 'owner' && u.active)) {
    throw bad('File sao lưu không có tài khoản Chủ cửa hàng nào đang dùng — khôi phục xong sẽ không vào được. Chưa thay đổi gì.');
  }
  const older = TABLES.filter((t) => !Array.isArray(dump[t]));
  const current = new Map(all('SELECT * FROM users').map((u) => [u.id, u]));
  /* File cũ lưu mật khẩu chữ thường: trùng với mật khẩu đang dùng thì giữ bản băm
     hiện có, khỏi bắt cả tiệm đăng nhập lại vô cớ */
  dump.users = dump.users.map((u) => {
    const c = current.get(u.id);
    return c && !isHashed(u.password) && verifySecret(u.password, c.password) ? { ...u, password: c.password } : u;
  });
  const safety = snapshotFirst();
  /* PRAGMA foreign_keys không có tác dụng bên trong giao dịch, phải đặt ở ngoài */
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    tx(() => {
      for (const t of [...TABLES].reverse()) run(`DELETE FROM ${t}`);
      for (const t of TABLES) {
        const rows = dump[t];
        if (!Array.isArray(rows) || !rows.length) continue;
        /* Chỉ nhận cột có thật — tên cột trong file không được chui vào câu lệnh */
        const known = new Set(all(`PRAGMA table_info(${t})`).map((x) => x.name));
        const cols = Object.keys(rows[0]).filter((x) => known.has(x));
        const stmt = db.prepare(`INSERT INTO ${t}(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`);
        for (const row of rows) stmt.run(...cols.map((x) => row[x] ?? null));
      }
      hashPlainSecrets();
      /* Mã đăng nhập trên các máy chỉ còn dùng được nếu đúng là người đó, không đổi gì */
      for (const u of all('SELECT * FROM users')) {
        const c = current.get(u.id);
        const same = c && c.username === u.username && c.role === u.role && c.active === u.active && c.password === u.password;
        const top = Math.max(Number(u.token_ver) || 0, Number(c?.token_ver) || 0);
        run('UPDATE users SET token_ver = ? WHERE id = ?', [same ? top : top + 1, u.id]);
      }
    });
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
  /* File sao lưu từ trước plan 30 không có sổ mã vạch và bộ đếm: dựng lại */
  ensureBarcodeRegistry();
  seedCategories();
  const broken = all('PRAGMA foreign_key_check').length;
  const warnings = [];
  if (older.length) warnings.push(`File từ bản cũ, chưa có ${older.length} bảng mới (${older.join(', ')}) nên các phần đó đang trống.`);
  if (broken) warnings.push(`Có ${broken} dòng tham chiếu tới dữ liệu không còn trong file.`);
  logActivity(null, 'restore', 'system', null, `Khôi phục dữ liệu, bản trước đó: ${safety}`);
  return {
    ok: true, safety_backup: safety, warnings,
    message: ['Khôi phục dữ liệu thành công. Dữ liệu cũ đã được sao lưu lại trước đó.', ...warnings].join(' '),
  };
}

/** Nhập lại dữ liệu từ file sao lưu JSON (ghi đè toàn bộ). */
r.post('/restore', (req, res) => {
  const dump = req.body;
  if (!dump?._meta || dump._meta.app !== 'thanh-hoa-pos') {
    return res.status(400).json({ error: 'File sao lưu không hợp lệ (không phải bản sao lưu của phần mềm này).' });
  }
  try {
    res.json(restoreDump(dump));
  } catch (e) {
    res.status(e.status || 400).json({ error: 'Khôi phục thất bại: ' + e.message });
  }
});

/* ---------------------- Bản sao lưu nằm trên máy chủ ------------------ */

r.get('/backups', (req, res) => {
  res.json({ dir: BACKUP_DIR, last_error: backupState.last_error, rows: listBackups() });
});

r.post('/backups', (req, res) => {
  try { res.json({ ok: true, name: backupNow('tay') }); } catch (e) {
    res.status(500).json({ error: 'Không sao lưu được: ' + e.message });
  }
});

r.get('/backups/:name', (req, res) => {
  const p = backupPath(req.params.name);
  if (!p) return res.status(404).json({ error: 'Không tìm thấy bản sao lưu này.' });
  res.download(p, req.params.name);
});

/** Khôi phục từ một bản trên máy chủ. Gõ xác nhận vì ghi đè toàn bộ. */
r.post('/backups/:name/restore', (req, res) => {
  const p = backupPath(req.params.name);
  if (!p) return res.status(404).json({ error: 'Không tìm thấy bản sao lưu này.' });
  if (req.body?.confirm !== 'KHOI-PHUC') {
    return res.status(400).json({ error: 'Cần gõ đúng chuỗi xác nhận để thực hiện.' });
  }
  let src;
  try {
    src = new DatabaseSync(p, { readOnly: true });
    const have = new Set(src.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((x) => x.name));
    const dump = {};
    for (const t of TABLES) if (have.has(t)) dump[t] = src.prepare(`SELECT * FROM ${t}`).all();
    src.close();
    src = null;
    res.json(restoreDump(dump));
  } catch (e) {
    res.status(e.status || 400).json({ error: 'Khôi phục thất bại: ' + e.message });
  } finally {
    src?.close();
  }
});

/** Thông tin hệ thống + kích thước CSDL. */
r.get('/system-info', (req, res) => {
  let size = 0;
  try { size = fs.statSync(DB_FILE).size; } catch { /* chưa có file */ }
  const counts = {};
  for (const t of TABLES) counts[t] = get(`SELECT COUNT(*) AS n FROM ${t}`).n;
  res.json({
    db_file: DB_FILE,
    db_size: size,
    db_size_text: (size / 1024 / 1024).toFixed(2) + ' MB',
    node_version: process.version,
    counts,
  });
});

/** Xoá toàn bộ dữ liệu giao dịch, giữ lại danh mục. */
r.post('/clear-transactions', (req, res) => {
  if (req.body?.confirm !== 'XOA-DU-LIEU') {
    return res.status(400).json({ error: 'Cần gõ đúng chuỗi xác nhận để thực hiện.' });
  }
  let safety;
  try { safety = snapshotFirst(); } catch (e) { return res.status(500).json({ error: e.message }); }
  tx(() => {
    // Chỉ xoá chứng từ. Giữ lại danh mục: hàng hoá, định mức, khách, NCC, nhà xe.
    /* Gán tiền thu nợ và phiếu đổi hàng là chứng từ, xoá trước bảng cha */
    for (const t of ['voucher_uses', 'vouchers', 'debt_allocations', 'debt_adjustments', 'debt_closings',
      /* Sổ điểm tích luỹ đi theo hoá đơn — xoá chứng từ thì điểm cũng đi theo */
      'loyalty_entries',
      /* Sổ lương, kỳ lương, phiếu lương là chứng từ (nối với phiếu chi quỹ bị xoá
         bên dưới). Hồ sơ nhân viên là DANH MỤC nên giữ lại (plan 28, §4.5). */
      'payroll_awards', 'payroll_photos', 'payroll_attendance', 'payroll_entries', 'payroll_cycles',
      'payroll_settlements', 'payroll_closed_days',
      /* Hàng mua hộ vãng lai là chứng từ. Riêng consign_partners là DANH MỤC
         (hồ sơ chủ hàng) nên giữ lại, như khách và nhà cung cấp. */
      'sale_consign_items', 'consign_payments', 'consign_settlements',
      /* Hạn bảo hành từng bộ phận chốt theo hoá đơn — chứng từ. Khai báo bộ
         phận trên mặt hàng (product_warranty_parts) là danh mục, giữ lại. */
      'sale_item_warranty_parts',
      'sale_return_items', 'sale_returns', 'sale_items', 'sales',
      'purchase_return_custom_items', 'purchase_custom_items',
      'purchase_return_items', 'purchase_returns', 'purchase_items', 'purchases',
      'stock_take_items', 'stock_takes', 'stock_transfer_items', 'stock_transfers',
      'production_items', 'productions', 'draft_sales', 'doc_drafts',
      /* Phiếu báo hết hàng là chứng từ nên xoá. Riêng product_suppliers là
         DANH MỤC (khai mối nào bán món nào) nên giữ lại, như định mức. */
      'requisition_item_suppliers', 'requisition_items', 'requisitions',
      'warranty_custom_parts', 'warranty_fees',
      'warranty_parts', 'warranty_logs', 'warranty_photos', 'warranty_tickets', 'warranty_batches',
      'sale_order_deposits', 'sale_order_deliveries', 'sale_order_items', 'sale_orders',
      'cash_transactions', 'stock_moves', 'stock', 'activity_log']) {
      run(`DELETE FROM ${t}`);
    }
  });
  /* Ảnh phiếu ứng có chữ ký nhân viên: dòng sổ đã xoá thì file cũng không được nằm lại */
  try {
    for (const name of fs.readdirSync(PAYROLL_DIR)) fs.unlinkSync(path.join(PAYROLL_DIR, name));
  } catch { /* thư mục trống */ }
  res.json({ ok: true, safety_backup: safety, message: 'Đã xoá dữ liệu giao dịch (đã sao lưu lại trước khi xoá). Danh mục hàng hoá, định mức, khách hàng, NCC, nhà xe và hồ sơ nhân viên được giữ nguyên.' });
});

/* ==================================================================== *
 * XOÁ SẠCH TOÀN BỘ — VỀ NHƯ MÁY MỚI CÀI
 *
 * Khác với "xoá dữ liệu giao dịch" ở trên: cái này xoá luôn cả danh mục.
 * Dùng khi giao phần mềm cho tiệm khác, hoặc khi muốn nhập lại từ đầu.
 *
 * Giữ đúng hai thứ để còn đăng nhập vào được:
 *   - bảng users (tài khoản)
 *   - thiết lập cửa hàng, in ấn, bán hàng, bảo hành
 *
 * Có sao lưu CSDL trước khi xoá, nhưng ảnh thì KHÔNG lấy lại được. Đòi gõ đúng chuỗi xác nhận, và giao diện bắt tải
 * file sao lưu trước khi cho bấm.
 * ==================================================================== */

r.post('/reset-all', (req, res) => {
  if (req.body?.confirm !== 'XOA-TAT-CA') {
    return res.status(400).json({ error: 'Cần gõ đúng chuỗi xác nhận để thực hiện.' });
  }

  /* Thứ tự xoá đi từ bảng con lên bảng cha, để khoá ngoại không chặn */
  const ORDER = [
    'voucher_uses', 'vouchers', 'loyalty_entries',
    'debt_allocations', 'debt_adjustments', 'debt_closings',
    'cash_categories',
    /* Lương: thưởng năm, ảnh -> sổ lương -> kỳ -> phiếu lương -> nhân viên */
    'payroll_awards', 'payroll_photos', 'payroll_attendance', 'payroll_entries', 'payroll_cycles',
    'payroll_settlements', 'payroll_closed_days', 'employees',
    'activity_log', 'draft_sales', 'doc_drafts',
    /* Phiếu báo hết hàng: dòng -> mối được chọn -> phiếu */
    'requisition_item_suppliers', 'requisition_items', 'requisitions',
    'product_suppliers',
    'sale_order_deposits', 'sale_order_deliveries', 'sale_order_items', 'sale_orders',
    'warranty_custom_parts', 'warranty_fees',
    'warranty_parts', 'warranty_logs', 'warranty_photos', 'warranty_tickets', 'warranty_batches',
    'production_items', 'productions', 'product_boms',
    'stock_transfer_items', 'stock_transfers', 'stock_take_items', 'stock_takes',
    /* Hàng mua hộ vãng lai: dòng hàng -> đợt đối soát -> chủ hàng */
    'sale_consign_items', 'consign_payments', 'consign_settlements', 'consign_partners',
    'customer_product_notes',
    'sale_item_warranty_parts',
    'sale_return_items', 'sale_returns', 'sale_items', 'sales',
    'purchase_return_custom_items', 'purchase_custom_items',
    'purchase_return_items', 'purchase_returns', 'purchase_items', 'purchases',
    'cash_transactions', 'cash_accounts',
    'pos_featured', 'pos_featured_sets', 'product_images',
    'stock_moves', 'stock', 'product_warranty_parts',
    'product_price_tiers', 'product_prices', 'product_units', 'products',
    'supplier_phones', 'supplier_bank_accounts',
    'customers', 'suppliers', 'carriers', 'categories', 'price_lists', 'warehouses',
  ];

  /* Đếm trước để báo lại cho người dùng biết đã xoá những gì */
  const before = {};
  for (const t of ['products', 'customers', 'suppliers', 'sales', 'purchases', 'warranty_tickets']) {
    before[t] = get(`SELECT COUNT(*) AS n FROM ${t}`).n;
  }

  let safety;
  try { safety = snapshotFirst(); } catch (e) { return res.status(500).json({ error: e.message }); }

  let photosDeleted = 0;
  try {
    db.exec('PRAGMA foreign_keys = OFF');   // trong tx() thì lệnh này không có tác dụng
    tx(() => {
      for (const t of ORDER) run(`DELETE FROM ${t}`);
      /* Về như máy mới: sổ mã vạch trống, hai bộ đếm đếm lại từ 1 */
      run('DELETE FROM barcodes');
      run('UPDATE barcode_counter SET next_value = 1');
      run("DELETE FROM sqlite_sequence WHERE name NOT IN ('users')");
    });
    db.exec('PRAGMA foreign_keys = ON');
  } catch (e) {
    db.exec('PRAGMA foreign_keys = ON');
    return res.status(500).json({ error: 'Không xoá được: ' + e.message });
  }

  /* Ảnh bảo hành và ảnh hàng hoá nằm ngoài cơ sở dữ liệu, phải xoá riêng */
  for (const dir of [WARRANTY_DIR, PRODUCT_DIR, PAYROLL_DIR]) {
    try {
      for (const name of fs.readdirSync(dir)) {
        fs.unlinkSync(path.join(dir, name));
        photosDeleted++;
      }
    } catch { /* thư mục trống hoặc chưa có */ }
  }

  /* Dựng lại những thứ tối thiểu để phần mềm chạy được ngay */
  seedCategories();   // loại thu chi có sẵn chỉ nạp lúc khởi động — nạp lại ngay, khỏi phải bật lại máy chủ
  run("INSERT INTO warehouses(code, name, is_default, active) VALUES('KHO', 'Kho cửa hàng', 1, 1)");
  run("INSERT INTO price_lists(code, name, is_default, sort_order) VALUES('LE', 'Giá lẻ', 1, 1)");
  run(`INSERT INTO cash_accounts(code, name, type, opening_balance, active, sort_order)
       VALUES('QTM', 'Tiền mặt tại quầy', 'cash', 0, 1, 1)`);

  res.json({
    ok: true,
    deleted: before,
    photos_deleted: photosDeleted,
    safety_backup: safety,
    message: 'Đã xoá sạch dữ liệu. Tài khoản đăng nhập và thông tin cửa hàng được giữ lại. '
      + 'Đã dựng lại kho mặc định, bảng giá lẻ và quỹ tiền mặt để phần mềm chạy được ngay. '
      + `Bản sao lưu trước khi xoá nằm ở ${BACKUP_DIR} — giao máy cho tiệm khác thì xoá thư mục đó.`,
  });
});

export default r;
