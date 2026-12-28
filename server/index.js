import express from 'express';
import https from 'node:https';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

import catalog from './routes/catalog.js';
import partners from './routes/partners.js';
import purchases from './routes/purchases.js';
import sales from './routes/sales.js';
import inventory from './routes/inventory.js';
import production from './routes/production.js';
import warranty, { cleanupOldPhotos } from './routes/warranty.js';
import cash from './routes/cash.js';
import reports from './routes/reports.js';
import system from './routes/system.js';
import orders from './routes/orders.js';
import requisitions from './routes/requisitions.js';
import drafts from './routes/drafts.js';
import posExtras from './routes/pos-extras.js';
import consign from './routes/consign.js';
import debts from './routes/debts.js';
import barcodes from './routes/barcodes.js';
import payroll from './routes/payroll.js';
import loyalty from './routes/loyalty.js';
import { cleanupPayrollPhotos } from './payroll.js';
import phone from './phone.js';
import { ensureTls, lanChoices } from './tls.js';
import { DB_FILE } from './db.js';
import { permFor, isPublic } from './access-map.js';
import { isApproverRole } from './policy.js';
import { idempotency } from './idempotency.js';
import { dailyBackup } from './backup.js';
import { whoami, isLoginRequired, issueToken } from './guard.js';
import { permsOf, PERMISSIONS, ROLE_LABEL, ROLE_PERMISSIONS } from './permissions.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT) || 5175;
/* Cổng HTTPS cho điện thoại quét mã bằng camera: mặc định cổng thường +1000
   (5175 → 6175), để máy chủ thử ở 5176, 5177 không giành cổng của tiệm.
   HTTPS_PORT=0 là tắt hẳn. */
const HTTPS_PORT = process.env.HTTPS_PORT !== undefined && process.env.HTTPS_PORT !== ''
  ? Number(process.env.HTTPS_PORT) : PORT + 1000;
/* Chứng chỉ nằm cạnh file dữ liệu, tức trong data/ — không bao giờ lên git */
const TLS_DIR = process.env.POS_TLS_DIR || path.join(path.dirname(DB_FILE), 'tls');
const tlsState = { enabled: false, port: HTTPS_PORT, info: null, error: '' };

const app = express();
app.use(express.json({ limit: '80mb' }));

/* Nén gzip phản hồi JSON lớn (16/11/2026). Danh mục màn hình bán hàng với
   20.000 mã hàng là ~16 MB chữ; nén còn chừng một phần mười, qua Wi-Fi trong
   tiệm nhanh hơn hẳn. Đặt TRƯỚC lớp cắt giá vốn: lớp đó bọc res.json sau nên
   chạy trước, nén nhận dữ liệu đã cắt. Phản hồi nhỏ gửi thẳng, khỏi tốn công. */
const GZIP_MIN = 32 * 1024;
app.use('/api', (req, res, next) => {
  if (!/\bgzip\b/.test(req.headers['accept-encoding'] || '')) return next();
  const json = res.json.bind(res);
  res.json = (payload) => {
    const body = JSON.stringify(payload);
    if (body === undefined || body.length < GZIP_MIN) return json(payload);
    zlib.gzip(body, { level: 4 }, (err, buf) => {
      if (err || res.headersSent) { if (!res.headersSent) json(payload); return; }
      res.set('Content-Type', 'application/json; charset=utf-8');
      res.set('Content-Encoding', 'gzip');
      res.set('Vary', 'Accept-Encoding');
      res.end(buf);
    });
    return res;
  };
  next();
});

// Cho phép các máy khác trong LAN gọi API khi chạy dev (Vite ở cổng khác)
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-payroll-token, x-idempotency-key');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

/* Ai đang gọi + làm được những gì. Máy khách hỏi cái này sau khi đăng nhập
   để biết nên hiện những mục nào trên menu. */
app.get('/api/me', (req, res) => {
  const u = whoami(req);
  const login_required = isLoginRequired();
  if (!login_required) {
    // Tiệm tắt đăng nhập: một máy dùng chung, không phân quyền được.
    return res.json({
      login_required: false, user: null,
      can: Object.keys(PERMISSIONS), permissions: PERMISSIONS, role_labels: ROLE_LABEL,
      role_permissions: ROLE_PERMISSIONS,
    });
  }
  res.json({
    login_required: true,
    user: u ? { id: u.id, username: u.username, full_name: u.full_name, role: u.role } : null,
    /* Mã mới 30 ngày: máy mở phần mềm mỗi ngày thì không bao giờ phải đăng nhập lại */
    token: u && u.active ? issueToken(u) : undefined,
    can: u && u.active ? permsOf(u.role) : [],
    permissions: PERMISSIONS,
    role_labels: ROLE_LABEL,
    /* Bảng "Ai làm được gì" ở Thiết lập đọc từ đây — trước đây máy khách chép
       một bản riêng, lệch với máy chủ mỗi lần đổi quyền */
    role_permissions: ROLE_PERMISSIONS,
  });
});

/* Trang cài chứng chỉ cho điện thoại — đứng TRƯỚC phép chặn quyền, vì điện
   thoại phải cài được chứng chỉ rồi mới vào https để đăng nhập. */
app.use(phone(tlsState));

/* Chặn quyền cho toàn bộ API. Giao diện đã ẩn menu, nhưng ẩn menu chỉ cho
   gọn mắt — chặn thật phải nằm ở đây, không thì gõ thẳng địa chỉ là qua. */
app.use('/api', (req, res, next) => {
  if (!isLoginRequired()) return next();
  const u = whoami(req);
  if (isPublic(req.method, req.path)) {
    if (u?.active) req.user = u;
    return next();
  }
  const perm = permFor(req.method, req.path);
  if (!u) {
    return res.status(401).json({ error: 'Chưa đăng nhập. Hãy đăng nhập lại.', code: 'NO_AUTH' });
  }
  if (!u.active) {
    return res.status(403).json({ error: 'Tài khoản đã bị khoá.', code: 'INACTIVE' });
  }
  if (perm && !permsOf(u.role).includes(perm)) {
    return res.status(403).json({
      error: `Bạn không có quyền "${PERMISSIONS[perm] || perm}". `
           + 'Việc này cần chủ cửa hàng hoặc quản lý.',
      code: 'NO_PERM', need: perm,
    });
  }
  req.user = u;
  next();
});

/* Người lập chứng từ là người ĐANG ĐĂNG NHẬP, không phải số user_id máy khách
   khai — không thì thu ngân ghi hoá đơn dưới tên chủ tiệm được. Lùi ngày chứng
   từ cũng chỉ chủ / quản lý làm được. Bảng lương dùng user_id với nghĩa khác
   (nối nhân viên với tài khoản), thiết lập và khôi phục thì thân là dữ liệu. */
const RAW_BODY = /^\/(payroll|settings|restore|users|loyalty)(\/|$)/;
app.use('/api', (req, res, next) => {
  const b = req.body;
  /* Dòng trống (null) lẫn trong danh sách thì bỏ, khỏi nổ ở từng nơi đọc dòng */
  if (b && typeof b === 'object' && !Array.isArray(b) && !req.path.startsWith('/restore')) {
    for (const k of Object.keys(b)) if (Array.isArray(b[k])) b[k] = b[k].filter((x) => x !== null);
  }
  if (req.user && b && typeof b === 'object' && !Array.isArray(b)
    && ['POST', 'PUT'].includes(req.method) && !RAW_BODY.test(req.path)) {
    if (req.method === 'POST' || b.user_id !== undefined) b.user_id = req.user.id;
    if (!isApproverRole(req.user.role)) delete b.ts;
  }
  next();
});

/* Giá vốn: ai không có quyền xem thì cắt hẳn khỏi dữ liệu trả về, chứ không
   chỉ ẩn trên màn hình. Ẩn ở giao diện thì mở công cụ nhà phát triển ra là
   thấy, mà thợ phụ biết giá vốn thì chủ tiệm mất thế khi trả giá với mối. */
/* Giá nhập gần nhất cũng là giá vốn — lộ ra thì thu ngân biết tiệm lời bao nhiêu */
const COST_FIELDS = ['cost_price', 'unit_cost', 'cogs', 'avg_cost', 'profit', 'margin',
  'last_purchase_price',
  /* Giá trị tồn kho tính theo giá vốn (Tổng quan) — cộng ngược ra tổng giá vốn */
  'stock_value', 'sales_cogs', 'returns_cogs',
  /* Cột tên trơn "cost": giá tiệm bốc hàng mua hộ vãng lai (tài liệu 24),
     chi phí lắp ráp, tiền linh kiện thay khi sửa bảo hành. Ba chỗ đó đều
     là giá vốn thật, trước đây lọt ra ngoài vì tên cột không có hậu tố. */
  'cost',
  /* Hoa hồng hàng mua hộ chính là lãi của tiệm trên món đó; "payable" là
     số trả chủ hàng = tiền bán − hoa hồng, lộ ra thì trừ ngược ra hoa hồng
     (plan 31, 1.1d). Thu ngân vẫn khai mức hoa hồng lúc bán — khoá đó tên
     commission_value, không bị cắt. */
  'commission', 'payable', 'consign_commission',
  /* Mức hoa hồng thoả thuận (BRD nâng cấp, mục 5): thu ngân không được thấy nữa —
     thấy mức là suy ra ngay tiệm ăn bao nhiêu trên mỗi món */
  'commission_value', 'commission_type',
  /* Ngày cập nhật giá vốn / ngày nhập gần nhất (plan 31, 1.4b) đi kèm con số, chủ tiệm chốt
     chỉ người xem được giá vốn mới thấy */
  'cost_updated_at', 'last_purchase_at',
  /* Giá vốn từng dòng phiếu nhập đã vào kho (plan 31, 5.1d) */
  'cost_unit'];

/* Cắt cả ở phản hồi của lệnh ghi, không chỉ lệnh đọc: lưu giỏ linh kiện sửa
   chữa hay sửa giá xong, máy chủ trả lại nguyên phiếu kèm giá vốn từng dòng. */
app.use('/api', (req, res, next) => {
  if (!isLoginRequired()) return next();
  const u = whoami(req);
  if (u && u.active && permsOf(u.role).includes('cost.view')) return next();

  const strip = (v) => {
    if (Array.isArray(v)) return v.map(strip);
    if (v && typeof v === 'object') {
      const out = {};
      for (const [k, val] of Object.entries(v)) {
        if (COST_FIELDS.includes(k)) continue;
        out[k] = strip(val);
      }
      return out;
    }
    return v;
  };
  const json = res.json.bind(res);
  res.json = (payload) => json(strip(payload));
  next();
});

/* Đứng SAU lớp cắt giá vốn: nhớ dữ liệu gốc, trả lại vẫn đi qua lớp cắt */
app.use('/api', idempotency);

app.use('/api', payroll, loyalty, debts, barcodes, catalog, partners, purchases, sales, posExtras, orders, requisitions, drafts,
  consign, inventory, production, warranty, cash, reports, system);

app.use('/api', (req, res) => res.status(404).json({ error: 'Không tìm thấy API: ' + req.path }));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  /* Thân gửi lên hỏng hoặc quá lớn là lỗi của lời gọi, không phải máy chủ hỏng */
  const status = Number(err.status || err.statusCode);
  if (status >= 400 && status < 500) {
    const text = { 'entity.parse.failed': 'Dữ liệu gửi lên không đọc được.', 'entity.too.large': 'Dữ liệu gửi lên quá lớn.' };
    return res.status(status).json({ error: text[err.type] || err.message, code: err.code });
  }
  console.error('[LỖI]', err);
  return res.status(500).json({ error: err.message || 'Lỗi máy chủ' });
});

// Phục vụ giao diện đã build (chế độ chạy thật trong tiệm)
const DIST = path.join(ROOT, 'dist');
if (fs.existsSync(DIST)) {
  app.use(express.static(DIST));
  app.get('*', (req, res) => res.sendFile(path.join(DIST, 'index.html')));
}

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (ni.family === 'IPv4' && !ni.internal) out.push(ni.address);
    }
  }
  return out;
}

// Dọn ảnh bảo hành quá hạn: chạy lúc khởi động rồi mỗi 24 giờ một lần.
// Máy chủ trong tiệm thường bật cả ngày nên không cần lịch phức tạp.
/* Ảnh phiếu ứng lương của kỳ đã chốt: xoá sau số tháng chủ tiệm đặt (plan 28, §7.3) */
const cleanupAll = () => {
  try { cleanupOldPhotos(); } catch (e) { console.error('[dọn ảnh] lỗi:', e.message); }
  try { cleanupPayrollPhotos(); } catch (e) { console.error('[dọn ảnh lương] lỗi:', e.message); }
};
cleanupAll();
setInterval(cleanupAll, 24 * 60 * 60 * 1000).unref();

dailyBackup();
setInterval(dailyBackup, 60 * 60 * 1000).unref();

/* ------------------------------ HTTPS nội bộ ------------------------------ */
let httpsServer = null;
if (HTTPS_PORT > 0) {
  try {
    tlsState.info = ensureTls(TLS_DIR);
    httpsServer = https.createServer({ key: tlsState.info.key, cert: tlsState.info.cert }, app);
    httpsServer.on('error', (e) => {
      /* Lỗi HTTPS không được kéo sập máy chủ chính: máy tính trong tiệm vẫn
         bán bình thường qua http, chỉ điện thoại mất camera quét mã. */
      tlsState.enabled = false;
      tlsState.error = e.code === 'EADDRINUSE'
        ? `Cổng ${HTTPS_PORT} đang có chương trình khác dùng.` : e.message;
      console.error('[HTTPS] không mở được:', tlsState.error);
    });
    httpsServer.listen(HTTPS_PORT, '0.0.0.0', () => { tlsState.enabled = true; });

    /* Máy chủ đổi IP (cắm mạng khác, modem cấp lại) thì cấp lại chứng chỉ
       máy chủ bằng CÙNG chứng chỉ gốc và nạp nóng — không phải khởi động lại,
       điện thoại cũng không phải cài lại. */
    setInterval(() => {
      try {
        const next = ensureTls(TLS_DIR);
        if (next.reissued) {
          httpsServer.setSecureContext({ key: next.key, cert: next.cert });
          console.log(`[HTTPS] đã cấp lại chứng chỉ máy chủ (${next.reissued})`);
        }
        tlsState.info = next;
      } catch (e) {
        console.error('[HTTPS] soát chứng chỉ lỗi:', e.message);
      }
    }, 5 * 60 * 1000).unref();
  } catch (e) {
    tlsState.error = `Không tạo được chứng chỉ: ${e.message}`;
    console.error('[HTTPS]', tlsState.error);
  }
} else {
  tlsState.error = 'HTTPS đang tắt (HTTPS_PORT=0).';
}

app.listen(PORT, '0.0.0.0', () => {
  const hasUI = fs.existsSync(DIST);
  console.log('');
  console.log('  ┌────────────────────────────────────────────────┐');
  console.log('  │   TIỆM ĐIỆN THẠNH HOÀ - Phần mềm bán hàng      │');
  console.log('  └────────────────────────────────────────────────┘');
  console.log('');
  console.log(`  Máy này:      http://localhost:${PORT}`);
  for (const ip of lanAddresses()) {
    console.log(`  Máy trong tiệm: http://${ip}:${PORT}`);
  }
  if (tlsState.info) {
    const phoneIp = lanChoices().find((a) => !a.virtual)?.ip;
    console.log('');
    if (tlsState.info.createdCA) console.log('  Đã tạo chứng chỉ nội bộ mới của tiệm.');
    if (phoneIp) {
      console.log(`  Điện thoại quét mã bằng camera: https://${phoneIp}:${HTTPS_PORT}`);
      console.log(`  Cài chứng chỉ lần đầu tại:       http://${phoneIp}:${PORT}/dien-thoai`);
    }
  }
  if (!hasUI) {
    console.log('');
    console.log('  (Chưa build giao diện — đang ở chế độ phát triển.');
    console.log('   Mở địa chỉ Vite hiện ở dòng bên dưới để dùng.)');
  }
  console.log('');
  console.log('  Nhấn Ctrl+C để tắt máy chủ.');
  console.log('');
});
