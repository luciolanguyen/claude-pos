/* ====================================================================
   SAO LƯU TỰ ĐỘNG

   Mỗi ngày một bản, chép nguyên CSDL bằng VACUUM INTO (chép được lúc máy đang
   bán, ra một file lành lặn). Thêm một bản ngay trước mỗi việc không quay lại
   được: khôi phục, xoá giao dịch, xoá sạch.

   Mặc định nằm ở data/backups — CÙNG Ổ với dữ liệu thật, cứu được lúc bấm nhầm
   chứ không cứu được lúc hỏng ổ. Cắm USB thì đặt POS_BACKUP_DIR trỏ sang đó.
   POS_BACKUP=off là tắt bản hằng ngày.
   Ảnh (bảo hành, hàng hoá, phiếu lương) không nằm trong CSDL nên không có ở đây.
   ==================================================================== */
import fs from 'node:fs';
import path from 'node:path';
import { db, DB_FILE } from './db.js';

const NAME = path.basename(DB_FILE, path.extname(DB_FILE));
export const BACKUP_DIR = process.env.POS_BACKUP_DIR
  ? path.resolve(process.env.POS_BACKUP_DIR)
  : path.join(path.dirname(DB_FILE), NAME === 'pos' ? 'backups' : `backups-${NAME}`);

const KEEP = { ngay: 14, tay: 10, truoc: 10 };
const MONTHS = 12;
const FILE = new RegExp(`^${NAME.replace(/[^\w-]/g, '.')}-(\\d{8})-(\\d{6})(?:-\\d+)?-(ngay|tay|truoc)\\.db$`);
export const REASONS = { ngay: 'Tự động hằng ngày', tay: 'Bấm sao lưu', truoc: 'Trước khi khôi phục / xoá' };

export const state = { last_error: null };

export function listBackups() {
  let names = [];
  try { names = fs.readdirSync(BACKUP_DIR); } catch { return []; }
  return names.map((name) => {
    const m = FILE.exec(name);
    if (!m) return null;
    const [, d, t, kind] = m;
    return {
      name, kind, reason: REASONS[kind], day: d,
      created_at: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)} ${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4)}`,
      size: fs.statSync(path.join(BACKUP_DIR, name)).size,
    };
  }).filter(Boolean).sort((a, b) => (a.name < b.name ? 1 : -1));
}

/** Đường dẫn của một bản sao lưu, chỉ nhận tên đúng khuôn (không cho chui ra ngoài thư mục). */
export function backupPath(name) {
  if (!FILE.test(String(name))) return null;
  const p = path.join(BACKUP_DIR, name);
  return fs.existsSync(p) ? p : null;
}

function prune() {
  const list = listBackups();
  const keep = new Set();
  for (const [kind, n] of Object.entries(KEEP)) {
    list.filter((b) => b.kind === kind).slice(0, n).forEach((b) => keep.add(b.name));
  }
  /* Bản hằng ngày đầu tiên của mỗi tháng giữ lại một năm */
  const months = new Map();
  for (const b of list) if (b.kind === 'ngay') months.set(b.day.slice(0, 6), b.name);
  [...months.values()].slice(0, MONTHS).forEach((n) => keep.add(n));
  for (const b of list) if (!keep.has(b.name)) fs.unlinkSync(path.join(BACKUP_DIR, b.name));
}

/** Sao lưu ngay. Ném lỗi nếu không ghi được. Không gọi trong tx(). */
export function backupNow(kind = 'tay') {
  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const [d, t] = new Date().toLocaleString('sv-SE').split(' ');
    const stem = `${NAME}-${d.replaceAll('-', '')}-${t.replaceAll(':', '')}`;
    let name = `${stem}-${kind}.db`;
    for (let i = 2; fs.existsSync(path.join(BACKUP_DIR, name)); i += 1) name = `${stem}-${i}-${kind}.db`;
    const tmp = path.join(BACKUP_DIR, `${name}.tmp`);
    fs.rmSync(tmp, { force: true });
    db.exec(`VACUUM INTO '${tmp.replaceAll("'", "''")}'`);
    fs.renameSync(tmp, path.join(BACKUP_DIR, name));
    state.last_error = null;
    try { prune(); } catch (e) { console.error('[sao lưu] không dọn được bản cũ:', e.message); }
    return name;
  } catch (e) {
    state.last_error = e.message;
    throw e;
  }
}

/** Chạy lúc khởi động và mỗi giờ: hôm nay chưa có bản nào thì làm một bản. */
export function dailyBackup() {
  if (process.env.POS_BACKUP === 'off') return;
  const today = new Date().toLocaleDateString('sv-SE').replaceAll('-', '');
  if (listBackups().some((b) => b.kind === 'ngay' && b.day === today)) return;
  try {
    console.log(`[sao lưu] đã lưu ${backupNow('ngay')}`);
  } catch (e) {
    console.error('[sao lưu] LỖI, hôm nay chưa có bản sao lưu:', e.message);
  }
}
