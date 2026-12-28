/* ====================================================================
   CHỐNG GỬI TRÙNG

   Wi-Fi chập chờn: máy chủ đã lập xong hoá đơn mà câu trả lời không về tới
   quầy, thu ngân bấm lại là thành hai hoá đơn. Máy khách gắn một khoá cho mỗi
   lần bấm; cùng khoá thì máy chủ trả lại đúng kết quả cũ, không làm lần hai.
   Giữ trong bộ nhớ một ngày — khởi động lại máy chủ là quên.
   ==================================================================== */
import crypto from 'node:crypto';

const TTL = 24 * 60 * 60 * 1000;
const MAX = 1000;
const seen = new Map();            // khoá -> { hash, at, status, payload, waiting: [] | null }
const SKIP = /^\/(login|auth|payroll\/unlock|restore|backups|clear-transactions|reset-all)(\/|$)/;

export function idempotency(req, res, next) {
  const key = String(req.headers['x-idempotency-key'] || '');
  if (req.method !== 'POST' || !/^[\w-]{8,80}$/.test(key) || SKIP.test(req.path)) return next();

  const id = `${req.user?.id || 0}|${key}`;
  const hash = crypto.createHash('sha256').update(`${req.path}\n${JSON.stringify(req.body ?? null)}`).digest('hex');
  const now = Date.now();
  const old = seen.get(id);
  if (old && now - old.at < TTL) {
    if (old.hash !== hash) {
      return res.status(409).json({ error: 'Khoá chống gửi trùng đã dùng cho một yêu cầu khác.', code: 'IDEMPOTENCY_MISMATCH' });
    }
    res.set('X-Idempotent-Replay', '1');
    if (old.waiting) { old.waiting.push(res); return undefined; }
    return res.status(old.status).json(old.payload);
  }

  for (const [k, v] of seen) {
    if (seen.size < MAX && now - v.at < TTL) break;
    if (v.waiting) continue;
    seen.delete(k);
  }
  const entry = { hash, at: now, status: 0, payload: null, waiting: [] };
  seen.set(id, entry);

  const finish = (status, payload) => {
    if (!entry.waiting) return;
    const list = entry.waiting;
    entry.waiting = null;
    entry.status = status;
    entry.payload = payload;
    /* Bị từ chối thì chưa có gì được ghi — cho thử lại bằng chính khoá đó */
    if (status >= 400) seen.delete(id);
    for (const r of list) r.status(status).json(payload);
  };
  const json = res.json.bind(res);
  res.json = (payload) => { const out = json(payload); finish(res.statusCode, payload); return out; };
  res.on('finish', () => finish(500, { error: 'Yêu cầu trước không có kết quả. Hãy thử lại.' }));
  return next();
}
