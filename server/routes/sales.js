import { Router } from 'express';
import {
  all, get, run, tx, nextCode, moveStock, costOf, resolveUnitId, searchWhere,
  addCashTx, defaultCashAccount, customerDebt, getSettings, pageParams, partUntil,
  logActivity, reverseCashOf, stockShortage } from '../db.js';
import {
  posPolicy, isApproverRole, peekApproval, consumeApproval, discountExposure, listPriceOf,
  maxDebtDaysFor,
} from '../policy.js';
import { roleCan } from '../permissions.js';
import { debtBreakdown, overdueInvoices } from '../debt.js';
import { undoDelivery } from './orders.js';
import { createVoucher, lookupVoucher, redeemVoucher, restoreVouchersOf } from '../vouchers.js';
import { isLoginRequired } from '../guard.js';
import { salaryEmployee, recordSalePurchase, reverseSalePurchase } from '../payroll.js';
import {
  loyaltyConfig, earnBase, earnPoints, redeemPlan, redeemPoints, revokePoints, refundPoints,
  pointsBalance, pointsPeriod,
} from '../loyalty.js';

const r = Router();

/* ============================ HOÁ ĐƠN BÁN ========================== */

r.get('/sales', (req, res) => {
  const {
    q = '', customer_id, from, to, status, payment_method, unpaid, user_id, match = 'contains',
  } = req.query;
  const where = [];
  const params = [];
  if (q.trim()) {
    /* Tìm song song ở khách chủ VÀ người mua hộ (tài liệu 03): khách gọi
       hỏi "hôm trước con tôi ra mua" thì phải ra được hoá đơn đó. */
    /* Tìm chính xác thì khớp trọn cả ô; tìm có chứa thì không bắt đúng thứ
       tự từ (tài liệu 13 mục 2.1, tài liệu 16 mục 3) */
    const c = searchWhere(
      ['s.code', 'c.name', 'c.phone', 'c.phone2', 'c.phone3', 's.buyer_name', 's.buyer_phone'],
      q, match);
    where.push(c.sql);
    params.push(...c.params);
  }
  if (customer_id) { where.push('s.customer_id = ?'); params.push(customer_id); }
  if (from) { where.push('date(s.ts) >= date(?)'); params.push(from); }
  if (to) { where.push('date(s.ts) <= date(?)'); params.push(to); }
  if (status) { where.push('s.status = ?'); params.push(status); }
  if (payment_method) { where.push('s.payment_method = ?'); params.push(payment_method); }
  if (user_id) { where.push('s.user_id = ?'); params.push(user_id); }
  /* Hoá đơn có món mua hộ chờ quản lý khai hoa hồng / giá bốc (mở từ Tổng quan) */
  /* Tiền thu hộ còn nằm ở người giao — lọc theo TRẠNG THÁI thu hộ, không theo
     hình thức thanh toán (đơn khách trả trước một phần vẫn có COD treo) */
  if (req.query.cod === 'pending') where.push("s.cod_status = 'pending'");
  if (req.query.review === '1') {
    where.push('EXISTS (SELECT 1 FROM sale_consign_items ci WHERE ci.sale_id = s.id AND ci.needs_review = 1)');
  }
  if (unpaid === '1') where.push("s.total > s.paid AND s.status = 'done'");

  /* Lọc riêng hoá đơn có hàng mua hộ (plan 31, hạng mục 4d) */
  if (req.query.consign === '1') {
    where.push('EXISTS (SELECT 1 FROM sale_consign_items ci WHERE ci.sale_id = s.id)');
  }
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const { page, size, offset } = pageParams(req.query);
  const total = get(`
    SELECT COUNT(*) AS n
    FROM sales s
    LEFT JOIN customers c ON c.id = s.customer_id
    LEFT JOIN users u ON u.id = s.user_id
    LEFT JOIN warehouses w ON w.id = s.warehouse_id
    ${w}`, params).n;

  const rows = all(`
    SELECT s.*, c.name AS customer_name, c.phone AS customer_phone, c.code AS customer_code,
           u.full_name AS user_name, w.name AS warehouse_name,
           (s.total - s.paid) AS remaining,
           /* Lãi của đơn giao hàng phải trừ tiền xe trả người giao (mục II.1),
              và trừ tiền khách gán bằng điểm tích luỹ — phần đó tiệm không thu
              được đồng nào (mục IV.1) */
           (s.total - s.vat_amount - s.cogs - s.shipper_fee - s.points_amount) AS profit,
           (SELECT COUNT(*) FROM sale_items si WHERE si.sale_id = s.id) AS item_count,
           /* Hàng mua hộ vãng lai tách riêng (plan 31, hạng mục 4d): nhìn
              danh sách hoá đơn phải phân biệt được đâu là hàng của tiệm,
              đâu là hàng bán giùm — hai thứ đó vào lãi theo hai cách khác
              nhau, mà tổng tiền hoá đơn thì gộp chung. */
           (SELECT COUNT(*) FROM sale_consign_items ci WHERE ci.sale_id = s.id) AS consign_count,
           (SELECT COALESCE(SUM(ci.amount), 0) FROM sale_consign_items ci
             WHERE ci.sale_id = s.id) AS consign_amount,
           (SELECT COALESCE(SUM(ci.commission), 0) FROM sale_consign_items ci
             WHERE ci.sale_id = s.id) AS consign_commission,
           (SELECT COUNT(*) FROM warranty_tickets wt
             WHERE wt.sale_id = s.id AND wt.status <> 'cancelled') AS warranty_count,
           /* Hai dấu nhận biết cho danh sách và cho hộp "Hoá đơn trong ngày"
              (yêu cầu 28/09, mục I.1 và II.1): đơn có giao tận nơi là ai cầm đi,
              và hoá đơn này có phải xuất từ đơn khách đặt trước hay không. */
           ca.name AS carrier_name,
           su.full_name AS shipper_user_name,
           (SELECT o.code FROM sale_order_deliveries sod
             JOIN sale_orders o ON o.id = sod.order_id
             WHERE sod.sale_id = s.id LIMIT 1) AS order_code
    FROM sales s
    LEFT JOIN customers c ON c.id = s.customer_id
    LEFT JOIN users u ON u.id = s.user_id
    LEFT JOIN warehouses w ON w.id = s.warehouse_id
    LEFT JOIN carriers ca ON ca.id = s.carrier_id
    LEFT JOIN users su ON su.id = s.shipper_user_id
    ${w}
    ORDER BY s.id DESC LIMIT ${size} OFFSET ${offset}`, params);
  /* Tổng của cả bộ lọc, để thẻ số liệu phía trên không phụ thuộc trang */
  const sums = get(`
    SELECT COUNT(*) AS count,
           COALESCE(SUM(s.total), 0) AS revenue,
           COALESCE(SUM(s.total - s.vat_amount - s.cogs - s.shipper_fee - s.points_amount), 0) AS profit,
           COALESCE(SUM(s.shipper_fee), 0) AS shipper_fee,
           COALESCE(SUM(MAX(s.total - s.paid, 0)), 0) AS unpaid
    FROM sales s
    LEFT JOIN customers c ON c.id = s.customer_id
    ${w ? w + " AND s.status = 'done'" : "WHERE s.status = 'done'"}`, params);
  res.json({ rows, total, page, page_size: size, totals: sums });
});

r.get('/sales/:id', (req, res) => {
  const s = get(`
    SELECT s.*, c.name AS customer_name, c.phone AS customer_phone, c.address AS customer_address,
           c.code AS customer_code, c.tax_code AS customer_tax_code, c.company_name AS customer_company,
           u.full_name AS user_name, w.name AS warehouse_name, pl.name AS price_list_name,
           emp.full_name AS salary_employee_name,
           (SELECT COALESCE(SUM(x.salary_refund), 0) FROM sale_returns x WHERE x.sale_id = s.id) AS salary_refunded,
           /* Điểm đã hoàn lại của hoá đơn này — hộp trả hàng cần biết còn hoàn được bao nhiêu */
           (SELECT COALESCE(SUM(x.points_refund), 0) FROM sale_returns x WHERE x.sale_id = s.id) AS points_refunded,
           ca.name AS carrier_name,
           su.full_name AS shipper_user_name,
           (SELECT o.code FROM sale_order_deliveries sod
             JOIN sale_orders o ON o.id = sod.order_id
             WHERE sod.sale_id = s.id LIMIT 1) AS order_code,
           /* Nợ cũ / nợ mới chụp lúc bán, để in lên hoá đơn (mục I.4) */
           s.debt_before AS customer_debt_before,
           s.debt_after AS customer_debt_after
    FROM sales s
    LEFT JOIN customers c ON c.id = s.customer_id
    LEFT JOIN employees emp ON emp.id = s.salary_employee_id
    LEFT JOIN users u ON u.id = s.user_id
    LEFT JOIN warehouses w ON w.id = s.warehouse_id
    LEFT JOIN price_lists pl ON pl.id = s.price_list_id
    LEFT JOIN carriers ca ON ca.id = s.carrier_id
    LEFT JOIN users su ON su.id = s.shipper_user_id
    WHERE s.id = ?`, [req.params.id]);
  if (!s) return res.status(404).json({ error: 'Không tìm thấy hoá đơn' });
  s.items = all(`
    SELECT si.*, p.sku, p.base_unit, p.barcode,
           /* Vị trí kệ: in lên phiếu soạn hàng cho nhân viên đi lấy (BRD mục 3) */
           p.location
    FROM sale_items si LEFT JOIN products p ON p.id = si.product_id
    WHERE si.sale_id = ?`, [s.id]);
  /* Hàng mua hộ vãng lai: in ra cho khách thì phẳng như hàng của tiệm,
     nhưng màn hình quản lý vẫn phải đọc được lấy của ai (tài liệu 24) */
  s.consign_items = all(`
    SELECT ci.*, (ci.amount - ci.commission) AS payable, st.code AS settlement_code
    FROM sale_consign_items ci
    LEFT JOIN consign_settlements st ON st.id = ci.settlement_id
    WHERE ci.sale_id = ? ORDER BY ci.id`, [s.id]);

  /* Giá khách THỰC TRẢ và số còn trả được của từng dòng — để hộp đổi trả
     tính tiền hoàn ngay trên màn hình, khớp đúng số máy chủ sẽ ghi */
  const returned = returnedByLine(s.id, s.items);
  const policy = posPolicy();
  for (const it of s.items) {
    it.warranty_parts = all(`SELECT name, duration, unit, until FROM sale_item_warranty_parts
                             WHERE sale_item_id = ? ORDER BY id`, [it.id]);
    it.net_unit_price = netUnitPrice(s, it);
    it.returned_qty = returned.get(it.id) || 0;
    it.returnable_qty = Math.max(0, it.qty - it.returned_qty);
    it.no_return_category = noReturnCategoryOf(it.product_id);
    /* Mặt hàng này của hoá đơn đã từng vào tiệm bảo hành / sửa chữa chưa */
    it.warranty_count = get(`
      SELECT COUNT(*) AS n FROM warranty_tickets
      WHERE sale_id = ? AND COALESCE(product_id, 0) = COALESCE(?, 0) AND status <> 'cancelled'`,
    [s.id, it.product_id]).n;
  }
  s.warranty_count = get(`SELECT COUNT(*) AS n FROM warranty_tickets
                          WHERE sale_id = ? AND status <> 'cancelled'`, [s.id]).n;
  s.age_days = get(`SELECT CAST(julianday('now','localtime') - julianday(?) AS INTEGER) AS d`, [s.ts]).d;
  s.return_days = policy.returnDays;
  s.return_expired = policy.returnDays > 0 && s.age_days > policy.returnDays;
  s.returns = all('SELECT id, code, ts, total FROM sale_returns WHERE sale_id = ?', [s.id]);
  s.store = getSettings().store || {};
  res.json(s);
});

/** Lỗi nghiệp vụ có mã, để tay xử lý route đổi thành HTTP 400. */
function badRequest(message, code) {
  const e = new Error(message);
  e.status = 400;
  if (code) e.code = code;
  return e;
}

/**
 * Lập một hoá đơn bán hàng. Dùng chung cho màn hình bán hàng và cho
 * việc giao hàng của đơn đặt hàng, nên tách khỏi tay xử lý HTTP.
 * Ném lỗi nếu thiếu hàng trong kho hoặc vượt hạn mức công nợ.
 */
/**
 * Soát các dòng hàng máy khách gửi lên: đơn vị phải có thật và hệ số quy đổi lấy
 * từ danh mục. Tin hệ số gửi lên thì bán 1 hộp mà kho chỉ trừ 1 cái, còn tên đơn
 * vị lạ thì không tra được giá niêm yết nên lọt luôn phép soát giảm giá.
 */
export function normalizeLines(items) {
  const amount = (v) => v === undefined || v === null || v === '' || (Number.isFinite(Number(v)) && Number(v) >= 0);
  for (const it of items) {
    const p = get('SELECT name FROM products WHERE id = ?', [Number(it.product_id) || 0]);
    if (!p) throw badRequest('Có dòng hàng không còn trong danh mục.', 'MISSING_PRODUCT');
    if (!Number.isFinite(Number(it.qty)) || ![it.price, it.discount, it.discount_percent].every(amount)
      || Number(it.discount_percent) > 100) {
      throw badRequest(`"${p.name}": số lượng, đơn giá hoặc giảm giá không hợp lệ.`, 'BAD_LINE');
    }
    const u = get('SELECT id, unit_name, factor FROM product_units WHERE product_id = ? AND id = ?',
      [it.product_id, Number(it.unit_id) || 0])
      || get('SELECT id, unit_name, factor FROM product_units WHERE product_id = ? AND unit_name = ?',
        [it.product_id, String(it.unit_name ?? '')]);
    if (!u) {
      throw badRequest(`"${p.name}" không có đơn vị "${it.unit_name || ''}". Bỏ dòng đó ra rồi thêm lại.`, 'BAD_UNIT');
    }
    it.unit_id = u.id;
    it.unit_name = u.unit_name;
    it.factor = u.factor;
  }
}

export function createSale(b) {
  const items = Array.isArray(b.items) ? b.items.filter((i) => Number(i.qty) > 0) : [];
  if (b._actor !== undefined) {
    normalizeLines(items);
    for (const k of ['discount', 'discount_percent', 'ship_fee']) {
      if (b[k] && !(Number(b[k]) >= 0)) throw badRequest('Giảm giá và phí giao không được là số âm.', 'BAD_AMOUNT');
    }
  }
  /* Khách hỏi món tiệm không có sẵn thì cả hoá đơn có thể CHỈ gồm hàng mua
     hộ vãng lai (tài liệu 24, phần 5.1) — không được chặn. */
  const hasConsign = (Array.isArray(b.consign_items) ? b.consign_items : [])
    .some((c) => String(c?.name || '').trim() && Number(c?.qty) > 0);
  if (!items.length && !hasConsign) throw badRequest('Hoá đơn phải có ít nhất 1 mặt hàng');

  const warehouseId = Number(b.warehouse_id) || get('SELECT id FROM warehouses WHERE is_default = 1')?.id;
  if (!warehouseId) throw badRequest('Chưa thiết lập kho');
  /* Kho hàng lỗi chỉ để chứa hàng khách trả bị hỏng (tài liệu 02) — không bán ra */
  if (get('SELECT is_defect FROM warehouses WHERE id = ?', [warehouseId])?.is_defect) {
    throw badRequest('Kho hàng lỗi chỉ chứa hàng khách trả bị hỏng, không bán ra được. Chọn kho đang bán.',
      'DEFECT_WAREHOUSE');
  }

  const settings = getSettings();
  const allowNegative = settings.allow_negative_stock === true;

  // Kiểm tra tồn kho
  if (!allowNegative) {
    const s = stockShortage(items.map((it) => ({
      productId: it.product_id, qty: Number(it.qty) * (Number(it.factor) || 1),
    })), warehouseId);
    if (s) throw badRequest(`"${s.name}" chỉ còn ${s.have} trong kho, không đủ bán ${s.need}.`, 'INSUFFICIENT_STOCK');
  }

  /* ------------------------------------------------------------------ *
   * Các chặn cần duyệt — soát TRƯỚC khi mở tx, khỏi ghi dở rồi lùi.
   *
   * _actor do route gắn vào sau khi trải thân yêu cầu (máy khách không tự
   * khai được):
   *   undefined  gọi nội bộ, ví dụ giao đơn đặt hàng — không soát giảm giá
   *   null       tiệm tắt đăng nhập — một máy dùng chung, coi như toàn quyền
   *   {role}     người đang đăng nhập
   * ------------------------------------------------------------------ */
  /* ---------------- Hàng mua hộ vãng lai (tài liệu 24, phần 5.1) -------
     Không trừ kho, không sinh mã hàng. Có chọn chủ hàng thì phần tiền còn
     lại sau hoa hồng là NỢ CHỦ HÀNG, chờ đối soát; không chọn ai thì tiệm
     tự bốc ngoài, trả đứt tại chỗ, giá bốc chính là giá vốn của dòng. */
  /* Thu ngân CHỈ gõ giá bán cho khách (BRD nâng cấp, mục 5). Hoa hồng và giá tiệm
     bốc ngoài là phần lãi của tiệm: người không có quyền xem giá vốn thì gõ lên
     cũng không tính — lấy mức mặc định trong hồ sơ chủ hàng, còn lại để quản lý
     khai sau khi hoá đơn đã xong. */
  const seeCost = b._actor === undefined || b._actor === null || roleCan(b._actor?.role, 'cost.view');

  const consign = (Array.isArray(b.consign_items) ? b.consign_items : [])
    .map((c) => {
      const name = String(c?.name || '').trim();
      if (!name) return null;
      const qty = Number(c.qty) || 0;
      if (qty <= 0) return null;
      const price = Math.max(0, Math.round(Number(c.price) || 0));
      const amount = Math.round(qty * price);
      const partnerId = Number(c.partner_id) || null;
      const dflt = partnerId && !seeCost
        ? get('SELECT commission_type, commission_value FROM consign_partners WHERE id = ?', [partnerId])
        : null;
      const ctype = (dflt ? dflt.commission_type : c.commission_type) === 'percent' ? 'percent' : 'amount';
      const cvalue = Math.max(0, Number(dflt ? dflt.commission_value : c.commission_value) || 0);
      /* Hoa hồng chỉ có nghĩa khi hàng của người khác. Tự bốc ngoài thì
         tiệm ăn chênh lệch chứ không "trích hoa hồng của chính mình". */
      const commission = partnerId
        ? Math.min(amount, ctype === 'percent'
          ? Math.round(amount * cvalue / 100) : Math.round(cvalue))
        : 0;
      /* Cần chủ tiệm / quản lý chốt lại sau (chủ tiệm góp ý 18/09/2026: "mọi tiền
         hoa hồng, chênh lệch sẽ được chốt lại sau"): MỌI món mua hộ do người không
         xem được giá vốn bán ra — kể cả khi đã lấy mức hoa hồng mặc định của chủ
         hàng — và món tiệm tự bốc mà chưa có giá bốc. */
      const needsReview = !seeCost || (!partnerId && !(Number(c.cost) > 0));
      return {
        partner_id: partnerId,
        name,
        needs_review: needsReview ? 1 : 0,
        unit_name: String(c.unit_name || '').trim() || null,
        qty,
        price,
        cost: partnerId || !seeCost ? 0 : Math.max(0, Math.round(Number(c.cost) || 0)),
        commission_type: ctype,
        commission_value: cvalue,
        commission,
        amount,
        note: String(c.note || '').trim() || null,
      };
    })
    .filter(Boolean);

  for (const c of consign) {
    if (!c.partner_id) continue;
    const row = get('SELECT id, name FROM consign_partners WHERE id = ?', [c.partner_id]);
    if (!row) throw badRequest(`Không tìm thấy chủ hàng của món "${c.name}".`, 'CONSIGN_PARTNER');
    c.partner_name = row.name;
  }

  const policy = posPolicy();
  const actor = b._actor;
  const fromRoute = actor !== undefined;
  const isApprover = actor === null || isApproverRole(actor?.role);
  const approval = peekApproval(b.approval_token);
  const approvalNotes = [];
  const needApproval = (message, code) =>
    Object.assign(badRequest(message, code), { needs_approval: true });
  const fmt = (v) => Math.round(v).toLocaleString('vi-VN');

  /* Ước tính tổng để soát — phải tính cùng cách với lúc lưu, nếu không đơn
     giảm giá theo % sẽ bị chặn oan. */
  const lineTotal = (it) => {
    const gross = Math.round(Number(it.qty) * Math.round(Number(it.price) || 0));
    const disc = it.discount_type === 'percent'
      ? Math.round(gross * (Number(it.discount_percent) || 0) / 100)
      : Math.round(Number(it.discount) || 0);
    return gross - Math.min(disc, gross);
  };
  /* Hàng mua hộ cũng là tiền khách phải trả: phải cộng vào ước tính, không
     thì phép soát hạn mức nợ tính thiếu. */
  const consign0 = consign.reduce((a, c) => a + c.amount, 0);
  const sub0 = items.reduce((a, it) => a + lineTotal(it), 0) + consign0;
  const orderDisc0 = b.discount_type === 'percent'
    ? Math.round(sub0 * (Number(b.discount_percent) || 0) / 100)
    : Math.round(Number(b.discount) || 0);
  const vat0 = b.is_vat_invoice
    ? items.reduce((a, it) => a + Math.round(lineTotal(it) * (Number(it.vat_rate) || 0) / 100), 0)
    : 0;
  const total0 = sub0 - Math.min(orderDisc0, sub0) + vat0 +
    (b.ship_payer === 'customer' ? Math.round(Number(b.ship_fee) || 0) : 0);

  /* Giao hàng: phần khách chưa trả ngay là tiền THU HỘ (COD), không phải nợ
     của khách (tài liệu 04). Chỉ khi quầy nói rõ đơn giao này ghi nợ
     (cod_mode = false) thì phần còn lại mới vào công nợ. */
  const hasDelivery = !!(b.delivery_address || b.carrier_id || b.tracking_code
    || b.shipper_name || b.shipper_user_id);
  const codMode = hasDelivery && b.cod_mode !== false;
  const paid0 = Math.max(0, Math.round(Number(b.paid) || 0));
  const voucherAsked = String(b.voucher_code || '').trim()
    ? Math.max(0, Math.round(Number(b.voucher_amount) || 0)) : 0;

  /* Mua hàng trừ vào lương nhân viên (plan 28, §6). BẮT BUỘC chọn nhân viên,
     không lấy mặc định người đang đứng quầy — không thì thu ngân tự mua ghi
     vào lương mình chỉ bằng hai lần bấm mà chẳng ai để ý (PAY-405). */
  const salaryAsked = Math.max(0, Math.round(Number(b.salary_amount) || 0));
  let salaryEmp = null;
  if (salaryAsked > 0) {
    if (!isLoginRequired()) {
      throw badRequest('Tiệm đang tắt đăng nhập nên bảng lương đóng — không trừ vào lương được.', 'SALARY_NEEDS_LOGIN');
    }
    if (codMode) throw badRequest('Đơn giao thu hộ (COD) không trừ vào lương được.', 'SALARY_COD');
    salaryEmp = salaryEmployee(b.salary_employee_id);
  }
  /* Điểm tích luỹ cũng là tiền khách gán vào hoá đơn (mục IV.1): không trừ ra
     thì phép soát hạn mức nợ tính thừa, khách bị chặn oan. */
  const pointsAsked0 = Math.max(0, Math.round(Number(b.points_used) || 0)) * loyaltyConfig().value;
  const newDebt = codMode
    ? 0 : Math.max(0, total0 - paid0 - voucherAsked - salaryAsked - pointsAsked0);

  /* 1. Giảm giá quá hạn mức thu ngân tự quyết (tài liệu 06).
        So với BẢNG GIÁ, không so với ô giảm giá — sửa tay đơn giá xuống
        rồi để ô giảm giá bằng 0 cũng là giảm. */
  if (fromRoute && !isApprover) {
    const exp = discountExposure(items, b.price_list_id, b);
    if (exp.max_percent > policy.cashierMaxDiscountPercent + 0.001) {
      if (!approval) {
        throw needApproval(
          `Đơn này giảm ${exp.max_percent}% so với bảng giá, vượt hạn mức `
          + `${policy.cashierMaxDiscountPercent}% thu ngân được tự giảm. Cần quản lý nhập mã PIN để duyệt.`,
          'DISCOUNT_LIMIT');
      }
      approvalNotes.push(`giảm giá ${exp.max_percent}%`);
    }
  }

  if (b.customer_id && newDebt > 0) {
    const c = get('SELECT name, debt_limit FROM customers WHERE id = ?', [b.customer_id]);

    /* 2. Còn hoá đơn nợ quá hạn thì không bán nợ thêm, bắt trả đủ (tài liệu 05).
          Chặn cứng, không mở bằng PIN: muốn bán nợ tiếp thì thu nợ cũ trước. */
    const maxDays = fromRoute ? maxDebtDaysFor(b.customer_id) : 0;
    if (maxDays > 0) {
      const od = overdueInvoices(b.customer_id, maxDays);
      if (od.length) {
        const oldest = od[0];
        throw badRequest(
          `"${c?.name}" còn ${od.length} hoá đơn nợ quá ${maxDays} ngày `
          + `(cũ nhất ${oldest.code}, ${oldest.age_days} ngày, còn nợ ${fmt(oldest.remaining)} đ). `
          + 'Đơn mới phải trả đủ tiền, không bán nợ thêm được.', 'OVERDUE_BLOCK');
      }
    }

    /* 3. Vượt hạn mức nợ: khoá lại, quản lý nhập PIN mới mở (tài liệu 05) */
    if (c?.debt_limit > 0) {
      const willOwe = customerDebt(b.customer_id) + newDebt;
      if (willOwe > c.debt_limit) {
        const message = `Công nợ của "${c.name}" sẽ là ${fmt(willOwe)} đ, vượt hạn mức ${fmt(c.debt_limit)} đ.`;
        if (!fromRoute) throw badRequest(message, 'DEBT_LIMIT');
        /* Kể cả chủ tiệm cũng phải gõ PIN: bán vượt hạn mức là một ngoại lệ
           có chủ đích, phải để lại dấu ai cho phép — không để lọt qua chỉ vì
           người đứng quầy lúc đó có vai trò cao. */
        if (!approval) {
          throw needApproval(`${message} Cần quản lý nhập mã PIN để cho bán nợ vượt hạn mức.`, 'DEBT_LIMIT');
        }
        approvalNotes.push(`bán nợ vượt hạn mức (${fmt(willOwe)}/${fmt(c.debt_limit)} đ)`);
      }
    }
  }

  return tx(() => {
      let subtotal = 0;
      let vatAmount = 0;
      let cogs = 0;
      for (const it of items) {
        const qty = Number(it.qty);
        const price = Math.round(Number(it.price) || 0);
        const gross = Math.round(qty * price);
        // Giảm giá dòng: theo % của tiền hàng dòng đó, hoặc số tiền cố định
        const disc = it.discount_type === 'percent'
          ? Math.round(gross * (Number(it.discount_percent) || 0) / 100)
          : Math.round(Number(it.discount) || 0);
        it._discount = Math.min(disc, gross);   // không giảm quá tiền hàng
        const amount = gross - it._discount;
        it._amount = amount;
        it._unitCost = costOf(it.product_id);
        subtotal += amount;
        if (b.is_vat_invoice) vatAmount += Math.round(amount * (Number(it.vat_rate) || 0) / 100);
        cogs += Math.round(qty * (Number(it.factor) || 1) * it._unitCost);
      }
      /* Hàng mua hộ: cộng tiền vào tạm tính, cộng giá vốn cho đúng lãi.
           - có chủ hàng: giá vốn là phần phải trả lại chủ (đã trừ hoa hồng);
           - tự bốc ngoài: giá vốn là tiền bỏ ra bốc hàng.
         Không tính thuế GTGT trên dòng mua hộ: hàng không có hoá đơn đầu vào. */
      for (const c of consign) {
        subtotal += c.amount;
        cogs += c.partner_id ? (c.amount - c.commission) : Math.round(c.qty * c.cost);
      }

      // Giảm giá toàn hoá đơn: theo % của tạm tính, hoặc số tiền cố định
      const discountType = b.discount_type === 'percent' ? 'percent' : 'amount';
      const discountPercent = discountType === 'percent' ? (Number(b.discount_percent) || 0) : 0;
      const discount = Math.min(
        discountType === 'percent'
          ? Math.round(subtotal * discountPercent / 100)
          : Math.round(Number(b.discount) || 0),
        subtotal
      );
      const shipFee = Math.round(Number(b.ship_fee) || 0);
      // Phí ship khách chịu thì cộng vào tiền khách phải trả
      const shipCharged = b.ship_payer === 'customer' ? shipFee : 0;
      const total = subtotal - discount + vatAmount + shipCharged;
      /* Tiền khách đưa (tiền mặt + chuyển khoản), chưa kể phiếu đổi hàng */
      const paidMoney = Math.max(0, Math.min(Math.round(Number(b.paid) || 0), total));

      /* Phiếu đổi hàng trả vào phần còn thiếu. Soát trước khi ghi hoá đơn;
         trừ phiếu thật sự ở dưới, sau khi hoá đơn đã có số. */
      const voucherCode = String(b.voucher_code || '').trim();
      let voucherUse = 0;
      if (voucherCode) {
        const v = lookupVoucher(voucherCode);
        if (!v) throw badRequest(`Không tìm thấy phiếu đổi hàng "${voucherCode}"`, 'VOUCHER_NOT_FOUND');
        if (!v.usable) throw badRequest(`Phiếu ${v.code}: ${v.why_not}`, 'VOUCHER_UNUSABLE');
        const asked = b.voucher_amount === undefined || b.voucher_amount === null || b.voucher_amount === ''
          || Number.isNaN(Number(b.voucher_amount)) ? v.balance : Math.round(Number(b.voucher_amount));
        voucherUse = Math.max(0, Math.min(asked, v.balance, total - paidMoney));
      }
      /* Điểm tích luỹ trả vào phần còn thiếu, sau tiền mặt và phiếu đổi hàng.
         Soát ở đây rồi mới ghi hoá đơn; sổ điểm bị trừ ở dưới, sau khi hoá đơn
         đã có số. Báo lỗi thẳng thay vì lặng lẽ hạ số điểm: quầy đã hứa với
         khách trừ bao nhiêu thì phải biết vì sao không trừ được. */
      const pointsPlan = redeemPlan({
        customerId: Number(b.customer_id) || null,
        points: b.points_used,
        total,
        due: total - paidMoney - voucherUse,
      });
      const pointsUse = pointsPlan.points;
      const pointsMoney = pointsPlan.money;
      /* Trừ lương trả vào phần còn thiếu sau tiền mặt, phiếu đổi hàng và điểm */
      const salaryUse = salaryEmp
        ? Math.max(0, Math.min(salaryAsked, total - paidMoney - voucherUse - pointsMoney)) : 0;
      const paid = paidMoney + voucherUse + pointsMoney + salaryUse;
      const changeGiven = Math.max(0, Math.round(Number(b.received) || 0) - paidMoney);
      const code = b.code?.trim() || nextCode('sales', 'HD');

      // Number(undefined) là NaN, mà ?? không bắt NaN — phải kiểm tra trước khi ép kiểu
      const num = (v, fallback) =>
        v === undefined || v === null || v === '' || Number.isNaN(Number(v))
          ? fallback
          : Math.round(Number(v));
      let cashAmount = num(b.cash_amount, b.payment_method === 'cash' ? paidMoney : 0);
      let transferAmount = num(b.transfer_amount, b.payment_method === 'transfer' ? paidMoney : 0);
      /* Tiền vào quỹ phải đúng bằng tiền ghi đã trả, không theo số máy khách khai.
         Đơn đổi hàng và giao đơn đặt trước tự lo phần tiền của mình (cọc, bù trừ). */
      if (fromRoute && !b._exchange) {
        transferAmount = Math.min(Math.max(0, transferAmount), paidMoney);
        cashAmount = paidMoney - transferAmount;
      }

      /* Thu hộ COD: phần còn lại của đơn giao. Treo ở đối tác vận chuyển tới
         lúc đối soát, không cộng vào nợ của khách. */
      const codAmount = codMode ? Math.max(0, total - paid) : 0;

      /* Người mua hộ. Chọn hồ sơ có sẵn thì chụp lại tên, số điện thoại lúc
         bán, để về sau người đó đổi số vẫn tra ra đúng ai đã đi mua. */
      let buyerId = Number(b.buyer_id) || null;
      let buyerName = String(b.buyer_name || '').trim() || null;
      let buyerPhone = String(b.buyer_phone || '').trim() || null;
      if (buyerId) {
        const bu = get('SELECT name, phone FROM customers WHERE id = ?', [buyerId]);
        if (bu) { buyerName = bu.name; buyerPhone = bu.phone || buyerPhone; } else buyerId = null;
      }
      if (buyerId && buyerId === Number(b.customer_id)) {
        buyerId = null; buyerName = null; buyerPhone = null;   // tự mua cho mình thì không phải mua hộ
      }

      const approvedBy = approvalNotes.length && approval ? approval.approver.id : null;

      /* Nợ khách trước hoá đơn này — đọc TRƯỚC khi chèn dòng bán, vì `customerDebt`
         cộng cả hoá đơn chưa trả hết (yêu cầu 28/09, mục I.4) */
      const debtBefore = b.customer_id ? customerDebt(Number(b.customer_id)) : null;
      const debtAfter = debtBefore === null ? null : debtBefore + Math.max(0, total - paid);

      const info = run(`
        INSERT INTO sales(code, ts, customer_id, warehouse_id, user_id, price_list_id,
                          subtotal, discount, discount_type, discount_percent,
                          vat_amount, total, cogs, paid, change_given,
                          payment_method, cash_amount, transfer_amount, status, is_vat_invoice, note,
                          delivery_name, delivery_phone, delivery_address, carrier_id, tracking_code,
                          ship_fee, ship_payer, cod_amount, delivery_status, delivery_note,
                          cod_status, shipper_name, shipper_user_id, shipper_phone,
                          shipper_fee, ship_weight, ship_size,
                          buyer_id, buyer_name, buyer_phone, voucher_amount,
                          approved_by, approval_note, debt_before, debt_after,
                          points_used, points_amount)
        VALUES(?, COALESCE(?, datetime('now','localtime')), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'done', ?, ?,
               ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
               ?, ?, ?, ?,
               ?, ?, ?,
               ?, ?, ?, ?,
               ?, ?, ?, ?,
               ?, ?)`,
        [code, b.ts || null, b.customer_id || null, warehouseId, b.user_id || null,
          b.price_list_id || null, subtotal, discount, discountType, discountPercent,
          vatAmount, total, cogs, paid, changeGiven,
          b.payment_method || 'cash', cashAmount, transferAmount,
          b.is_vat_invoice ? 1 : 0, String(b.note || '').slice(0, 255) || null,
          b.delivery_name || null, b.delivery_phone || null, b.delivery_address || null,
          b.carrier_id || null, b.tracking_code || null,
          shipFee, b.ship_payer || 'shop', codAmount,
          hasDelivery ? (b.delivery_status || 'pending') : null, b.delivery_note || null,
          codAmount > 0 ? 'pending' : null,
          String(b.shipper_name || '').trim() || null, Number(b.shipper_user_id) || null,
          String(b.shipper_phone || '').trim() || null,
          /* Tiền trả cho tài xế: là CHI PHÍ của tiệm, khác hẳn phí ship thu
             của khách (tài liệu 14, mục 5.2) */
          Math.max(0, Math.round(Number(b.shipper_fee) || 0)),
          Math.max(0, Number(b.ship_weight) || 0),
          String(b.ship_size || '').trim() || null,
          buyerId, buyerName, buyerPhone, voucherUse,
          approvedBy, approvedBy ? approvalNotes.join('; ') : null,
          debtBefore, debtAfter,
          pointsUse, pointsMoney]);
      const saleId = Number(info.lastInsertRowid);

      for (const c of consign) {
        run(`INSERT INTO sale_consign_items(sale_id, partner_id, partner_name, name, unit_name,
                                            qty, price, cost, commission_type, commission_value,
                                            commission, amount, note, needs_review)
             VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [saleId, c.partner_id, c.partner_name || null, c.name, c.unit_name,
            c.qty, c.price, c.cost, c.commission_type, c.commission_value,
            c.commission, c.amount, c.note, c.needs_review || 0]);
      }

      if (voucherUse > 0) {
        redeemVoucher({ code: voucherCode, amount: voucherUse, saleId, customerId: b.customer_id });
      }
      /* Điểm tích luỹ (mục IV.1): trừ điểm khách dùng, rồi cộng điểm của đơn này.
         Không đồng nào chạy qua quỹ — điểm không phải tiền mặt. Khách lẻ không có
         hồ sơ thì không tích, không dùng. */
      if (pointsUse > 0) {
        redeemPoints({
          customerId: Number(b.customer_id), points: pointsUse, money: pointsMoney,
          saleId, saleCode: code, userId: b.user_id || null, ts: b.ts || null,
        });
      }
      const pointsEarned = earnPoints({
        customerId: Number(b.customer_id) || null,
        base: earnBase({ subtotal, discount, consignTotal: consign.reduce((a, c) => a + c.amount, 0) }),
        saleId, saleCode: code, userId: b.user_id || null, ts: b.ts || null,
      });
      if (pointsEarned > 0) run('UPDATE sales SET points_earned = ? WHERE id = ?', [pointsEarned, saleId]);
      /* Không vào quỹ (không đồng nào vào két), không thành nợ khách: ghi một dòng
         trừ vào sổ lương, cùng giao dịch với hoá đơn */
      if (salaryUse > 0) {
        run('UPDATE sales SET salary_amount = ?, salary_employee_id = ? WHERE id = ?', [salaryUse, salaryEmp.id, saleId]);
        recordSalePurchase({
          employeeId: salaryEmp.id, amount: salaryUse, saleId, saleCode: code,
          date: String(b.ts || '').slice(0, 10) || null, userId: b.user_id || null,
        });
      }

      for (const it of items) {
        const factor = Number(it.factor) || 1;
        // Hạn bảo hành tính sẵn từ số tháng nhập tay, để tra cứu cho nhanh
        const wm = Number(it.warranty_months) || 0;
        const wUntil = wm > 0
          ? get("SELECT date(COALESCE(?, datetime('now','localtime')), '+' || ? || ' months') AS d",
              [b.ts || null, wm]).d
          : null;

        /* Giá niêm yết lúc bán — để soát lại mức giảm thật so với bảng giá */
        /* Đủ số lượng ăn nấc sỉ thì giá niêm yết của dòng chính là giá nấc
           (tài liệu 22) — chốt luôn vào hoá đơn để sau này sửa bảng nấc
           cũng không làm hoá đơn cũ hiện ra mức giảm ảo. */
        const listPrice = listPriceOf(it.product_id, it.unit_name, b.price_list_id, it.qty);
        const itemInfo = run(`INSERT INTO sale_items(sale_id, product_id, name_snapshot, unit_id, unit_name, factor, qty,
                                    price, discount, discount_type, discount_percent,
                                    vat_rate, unit_cost, amount, note,
                                    warranty_months, warranty_until, serial, list_price, warranty_note)
             VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [saleId, it.product_id, it.name_snapshot || '',
            resolveUnitId(it.product_id, it.unit_id, it.unit_name),
            it.unit_name, factor, Number(it.qty),
            Math.round(Number(it.price) || 0), it._discount,
            it.discount_type === 'percent' ? 'percent' : 'amount',
            Number(it.discount_percent) || 0,
            Number(it.vat_rate) || 0, it._unitCost, it._amount, it.note || null,
            wm, wUntil, it.serial?.trim() || null,
            listPrice ?? Math.round(Number(it.price) || 0),
            /* Điều kiện bảo hành in lên phiếu bảo hành — chỉ khi dòng có bảo hành */
            wm > 0 ? (String(it.warranty_note ?? '').trim() || null) : null]);
        /* Bảo hành riêng từng bộ phận (plan 31, 3e): chốt hạn từng bộ phận vào
           hoá đơn ngay lúc bán. Thu ngân huỷ bảo hành của dòng (0 tháng) thì
           không chốt bộ phận nào. */
        if (wm > 0) {
          const saleItemId = Number(itemInfo.lastInsertRowid);
          for (const wp of all(`SELECT name, duration, unit FROM product_warranty_parts
                                WHERE product_id = ? ORDER BY sort_order, id`, [it.product_id])) {
            run(`INSERT INTO sale_item_warranty_parts(sale_item_id, name, duration, unit, until)
                 VALUES(?, ?, ?, ?, ?)`,
              [saleItemId, wp.name, wp.duration, wp.unit, partUntil(b.ts, wp.duration, wp.unit)]);
          }
        }
        moveStock({
          productId: it.product_id, warehouseId, qtyChange: -(Number(it.qty) * factor),
          unitCost: it._unitCost, refType: 'sale', refId: saleId, refCode: code,
          note: `Bán ${it.qty} ${it.unit_name}`, ts: b.ts || null,
        });
      }

      // Ghi quỹ: tiền mặt và chuyển khoản vào 2 tài khoản khác nhau
      const cust = b.customer_id ? get('SELECT name FROM customers WHERE id = ?', [b.customer_id]) : null;
      const partnerName = cust?.name || 'Khách lẻ';
      if (cashAmount > 0) {
        const acc = Number(b.cash_account_id) || defaultCashAccount('cash');
        if (acc) addCashTx({
          accountId: acc, direction: 'in', amount: cashAmount, category: 'sale',
          partnerType: 'customer', partnerId: b.customer_id || null, partnerName,
          refType: 'sale', refId: saleId, refCode: code, userId: b.user_id || null,
          note: `Thu tiền mặt hoá đơn ${code}`, ts: b.ts || null,
        });
      }
      if (transferAmount > 0) {
        const acc = Number(b.transfer_account_id) || defaultCashAccount('bank') || defaultCashAccount('cash');
        if (acc) addCashTx({
          accountId: acc, direction: 'in', amount: transferAmount, category: 'sale',
          partnerType: 'customer', partnerId: b.customer_id || null, partnerName,
          refType: 'sale', refId: saleId, refCode: code, userId: b.user_id || null,
          note: `Thu chuyển khoản hoá đơn ${code}`, ts: b.ts || null,
        });
      }
      /* Chốt lại "nợ mới" theo ĐÚNG sổ nợ, sau khi hoá đơn và các bút toán đã ghi
         xong (yêu cầu 28/09, mục I.4). Cộng tay total − paid thì sai ở đơn thu hộ
         COD: tiền đang nằm chỗ người giao nên sổ nợ chưa tính khách nợ, mà hoá đơn
         lại in như khách đang nợ. */
      if (b.customer_id) {
        run('UPDATE sales SET debt_after = ? WHERE id = ?', [customerDebt(Number(b.customer_id)), saleId]);
      }
      return {
        id: saleId, code, total, paid, change_given: changeGiven,
        cod_amount: codAmount, voucher_used: voucherUse, approved_by: approvedBy, salary_amount: salaryUse,
        points_used: pointsUse, points_amount: pointsMoney, points_earned: pointsEarned,
      };
  });
}

r.post('/sales', (req, res) => {
  try {
    /* _actor lấy từ phiên đăng nhập và gắn SAU khi trải thân yêu cầu — để
       máy khách không tự khai mình là chủ tiệm được */
    const out = createSale({ ...req.body, _actor: req.user ?? null, _exchange: false });
    if (out.approved_by) consumeApproval(req.body?.approval_token);
    res.json(out);
  } catch (e) {
    res.status(e.status || 400).json({
      error: e.message, code: e.code, needs_approval: e.needs_approval === true,
    });
  }
});

/** Khách trả thêm tiền cho hoá đơn nợ. */
r.post('/sales/:id/pay', (req, res) => {
  const s = get('SELECT * FROM sales WHERE id = ?', [req.params.id]);
  if (!s) return res.status(404).json({ error: 'Không tìm thấy hoá đơn' });
  const amount = Math.round(Number(req.body.amount) || 0);
  const remaining = s.total - s.paid;
  if (amount <= 0) return res.status(400).json({ error: 'Số tiền phải lớn hơn 0' });
  if (amount > remaining) return res.status(400).json({ error: `Hoá đơn chỉ còn nợ ${remaining.toLocaleString('vi-VN')} đ.` });

  const accountId = Number(req.body.account_id) || defaultCashAccount();
  const cust = s.customer_id ? get('SELECT name FROM customers WHERE id = ?', [s.customer_id]) : null;
  tx(() => {
    run('UPDATE sales SET paid = paid + ? WHERE id = ?', [amount, s.id]);
    if (accountId) addCashTx({
      accountId, direction: 'in', amount, category: 'sale',
      partnerType: 'customer', partnerId: s.customer_id, partnerName: cust?.name || 'Khách lẻ',
      refType: 'sale', refId: s.id, refCode: s.code,
      note: req.body.note || `Thu nợ hoá đơn ${s.code}`,
    });
  });
  res.json({ ok: true, sale: get('SELECT * FROM sales WHERE id = ?', [s.id]) });
});

/** Huỷ hoá đơn: nhập lại kho, hoàn tiền. */
r.post('/sales/:id/cancel', (req, res) => {
  const s = get('SELECT * FROM sales WHERE id = ?', [req.params.id]);
  if (!s) return res.status(404).json({ error: 'Không tìm thấy hoá đơn' });
  if (s.status === 'cancelled') return res.status(400).json({ error: 'Hoá đơn này đã bị huỷ' });
  /* Món mua hộ đã chốt đối soát (có khi đã trả tiền chủ hàng) mà huỷ hoá đơn
     thì tiệm hoàn tiền khách xong vẫn mất tiền đã trả chủ hàng — chặn lại.
     Chưa chốt thì huỷ được: dòng mua hộ tự rời danh sách chờ đối soát. */
  const settled = get(`SELECT COUNT(*) AS n, GROUP_CONCAT(DISTINCT st.code) AS codes
                       FROM sale_consign_items ci JOIN consign_settlements st ON st.id = ci.settlement_id
                       WHERE ci.sale_id = ?`, [s.id]);
  if (settled.n > 0) {
    return res.status(400).json({
      error: `Hoá đơn có ${settled.n} món mua hộ đã chốt đối soát với chủ hàng (${settled.codes}) nên không huỷ được. `
        + 'Khách trả lại hàng thì lập phiếu trả hàng, còn khoản đã trả chủ hàng thì thoả thuận riêng.',
      code: 'CONSIGN_SETTLED',
    });
  }

  /* Đã có phiếu trả hàng thì tiền và kho của phần trả đã chạy rồi — huỷ cả hoá
     đơn nữa là hoàn hai lần, nhập kho hai lần (soát 28/12/2026) */
  const ret = get('SELECT GROUP_CONCAT(code, \', \') AS codes FROM sale_returns WHERE sale_id = ?', [s.id]).codes;
  if (ret) {
    return res.status(400).json({
      error: `Hoá đơn đã có phiếu trả hàng (${ret}) nên không huỷ được — huỷ nữa là hoàn tiền hai lần. `
        + 'Khách trả nốt thì lập thêm phiếu trả hàng cho phần còn lại.',
      code: 'HAS_RETURN',
    });
  }
  const exch = get('SELECT code FROM sale_returns WHERE exchange_sale_id = ?', [s.id]);
  if (exch) {
    return res.status(400).json({
      error: `Hoá đơn này lập khi đổi hàng theo phiếu ${exch.code}, tiền đã bù trừ với món khách trả nên không huỷ được. `
        + 'Khách trả lại thì lập phiếu trả hàng.',
      code: 'EXCHANGE_SALE',
    });
  }

  tx(() => {
    const items = all('SELECT * FROM sale_items WHERE sale_id = ?', [s.id]);
    for (const it of items) {
      moveStock({
        productId: it.product_id, warehouseId: s.warehouse_id,
        qtyChange: it.qty * it.factor, unitCost: it.unit_cost,
        refType: 'sale', refId: s.id, refCode: s.code, note: `Huỷ hoá đơn ${s.code}`,
      });
    }
    /* Phần trả bằng lương không hoàn tiền mặt — đảo lại vào sổ lương (PAY-403),
       trừ phần đã hoàn vào lương qua phiếu trả hàng trước đó */
    const salaryPaid = Math.max(0, Number(s.salary_amount) || 0);
    if (salaryPaid > 0) {
      const refunded = get('SELECT COALESCE(SUM(salary_refund), 0) AS n FROM sale_returns WHERE sale_id = ?', [s.id]).n;
      reverseSalePurchase({
        employeeId: s.salary_employee_id, amount: salaryPaid - refunded, refType: 'sale_cancel', refId: s.id,
        refCode: s.code, saleCode: s.code, userId: req.user?.id || null, reason: `Huỷ hoá đơn ${s.code}`,
      });
    }
    /* Điểm tích luỹ (mục IV.1): huỷ đơn thì thu hồi điểm đã tích và trả lại
       điểm khách đã dùng. Trừ phần đã xử lý qua phiếu trả hàng trước đó. */
    if (s.customer_id) {
      const done = get(`SELECT COALESCE(SUM(points_revoked), 0) AS rev,
                               COALESCE(SUM(points_refund), 0) AS ref
                        FROM sale_returns WHERE sale_id = ?`, [s.id]);
      revokePoints({
        customerId: s.customer_id, points: (s.points_earned || 0) - done.rev,
        refType: 'sale_cancel', refId: s.id, refCode: s.code,
        userId: req.user?.id || null, note: `Huỷ hoá đơn ${s.code}`,
      });
      refundPoints({
        customerId: s.customer_id, points: (s.points_used || 0) - done.ref,
        money: s.points_amount || 0,
        refType: 'sale_cancel', refId: s.id, refCode: s.code,
        userId: req.user?.id || null, note: `Hoàn điểm do huỷ hoá đơn ${s.code}`,
      });
    }
    /* Tiền: đảo đúng những gì hoá đơn này đã đưa vào từng quỹ. Phần trả bằng
       phiếu đổi hàng trả lại vào phiếu, phần cọc trả lại cho đơn đặt hàng. */
    const cust = s.customer_id ? get('SELECT name FROM customers WHERE id = ?', [s.customer_id]) : null;
    const partner = { partnerType: 'customer', partnerId: s.customer_id, partnerName: cust?.name || 'Khách lẻ' };
    reverseCashOf({
      refType: 'sale', refId: s.id, refCode: s.code, category: 'sale_return',
      userId: req.user?.id || null, note: `Hoàn tiền do huỷ hoá đơn ${s.code}`, ...partner,
    });
    restoreVouchersOf(s.id);
    const deposit = undoDelivery(s.id);
    const accountId = defaultCashAccount();
    if (deposit > 0 && accountId) addCashTx({
      accountId, direction: 'out', amount: deposit, category: 'deposit_out',
      refType: 'sale', refId: s.id, refCode: s.code, userId: req.user?.id || null,
      note: `Hoàn cọc do huỷ hoá đơn ${s.code} (đơn đặt hàng đã huỷ)`, ...partner,
    });
    run("UPDATE sales SET status = 'cancelled', paid = 0 WHERE id = ?", [s.id]);
  });
  res.json({ ok: true });
});

/**
 * Quản lý khai / sửa hoa hồng và giá tiệm bốc của một dòng hàng mua hộ SAU KHI
 * hoá đơn đã xong (BRD nâng cấp, mục 5).
 *
 * Tiền khách trả không đổi — chỉ đổi phần lãi của tiệm, nên phải tính lại giá vốn
 * của hoá đơn. Dòng đã vào đợt đối soát thì khoá: sửa nữa là lệch số đã trả chủ hàng.
 */
r.put('/sales/:id/consign-items/:itemId', (req, res) => {
  try {
    const out = tx(() => {
      const sale = get('SELECT * FROM sales WHERE id = ?', [req.params.id]);
      if (!sale) throw badRequest('Không tìm thấy hoá đơn', 'SALE_NOT_FOUND');
      const it = get('SELECT * FROM sale_consign_items WHERE id = ? AND sale_id = ?',
        [req.params.itemId, sale.id]);
      if (!it) throw badRequest('Không tìm thấy dòng hàng mua hộ', 'ITEM_NOT_FOUND');
      if (it.settlement_id) {
        const st = get('SELECT code FROM consign_settlements WHERE id = ?', [it.settlement_id]);
        throw badRequest(`Dòng này đã vào đợt đối soát ${st?.code || ''} — sửa nữa là lệch tiền đã trả chủ hàng.`,
          'SETTLED');
      }
      const b = req.body || {};
      const ctype = b.commission_type === 'amount' ? 'amount' : 'percent';
      const cvalue = Math.max(0, Number(b.commission_value) || 0);
      const commission = it.partner_id
        ? Math.min(it.amount, ctype === 'percent'
          ? Math.round(it.amount * cvalue / 100) : Math.round(cvalue))
        : 0;
      const cost = it.partner_id ? 0 : Math.max(0, Math.round(Number(b.cost) || 0));
      /* Giá vốn dòng mua hộ: hàng gửi = phần trả lại chủ; tiệm tự bốc = tiền bỏ ra bốc */
      const oldCogs = it.partner_id ? (it.amount - it.commission) : Math.round(it.qty * it.cost);
      const newCogs = it.partner_id ? (it.amount - commission) : Math.round(it.qty * cost);
      run(`UPDATE sale_consign_items SET commission_type = ?, commission_value = ?, commission = ?,
             cost = ?, needs_review = 0 WHERE id = ?`,
      [ctype, it.partner_id ? cvalue : 0, commission, cost, it.id]);
      run('UPDATE sales SET cogs = cogs + ? WHERE id = ?', [newCogs - oldCogs, sale.id]);
      logActivity(req.user, 'update', 'sale_consign_item', it.id,
        `Khai lại hàng mua hộ "${it.name}" của hoá đơn ${sale.code}: `
        + (it.partner_id
          ? `hoa hồng ${cvalue}${ctype === 'percent' ? '%' : ' đ'} = ${commission.toLocaleString('vi-VN')} đ`
          : `giá bốc ${cost.toLocaleString('vi-VN')} đ/đơn vị`));
      return get(`SELECT ci.*, (ci.amount - ci.commission) AS payable
                  FROM sale_consign_items ci WHERE ci.id = ?`, [it.id]);
    });
    res.json(out);
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message, code: e.code });
  }
});

/* ========================== TRẢ HÀNG KHÁCH ========================= */

r.get('/sale-returns', (req, res) => {
  const { from, to, customer_id } = req.query;
  const where = [];
  const params = [];
  if (customer_id) { where.push('sr.customer_id = ?'); params.push(customer_id); }
  if (from) { where.push('date(sr.ts) >= date(?)'); params.push(from); }
  if (to) { where.push('date(sr.ts) <= date(?)'); params.push(to); }
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const { page, size, offset } = pageParams(req.query);
  const total = get(`
    SELECT COUNT(*) AS n
    FROM sale_returns sr
    LEFT JOIN customers c ON c.id = sr.customer_id
    LEFT JOIN sales s ON s.id = sr.sale_id
    LEFT JOIN warehouses w ON w.id = sr.warehouse_id
    ${w}`, params).n;

  const rows = all(`
    SELECT sr.*, c.name AS customer_name, s.code AS sale_code, w.name AS warehouse_name
    FROM sale_returns sr
    LEFT JOIN customers c ON c.id = sr.customer_id
    LEFT JOIN sales s ON s.id = sr.sale_id
    LEFT JOIN warehouses w ON w.id = sr.warehouse_id
    ${w}
    ORDER BY sr.id DESC LIMIT ${size} OFFSET ${offset}`, params);
  const sums = get(`
    SELECT COUNT(*) AS count,
           COALESCE(SUM(sr.total), 0) AS total,
           COALESCE(SUM(sr.refunded), 0) AS refunded
    FROM sale_returns sr
    LEFT JOIN customers c ON c.id = sr.customer_id
    ${w}`, params);
  res.json({ rows, total, page, page_size: size, totals: sums });
});

r.get('/sale-returns/:id', (req, res) => {
  const sr = get(`
    SELECT sr.*, c.name AS customer_name, c.phone AS customer_phone,
           s.code AS sale_code, w.name AS warehouse_name
    FROM sale_returns sr
    LEFT JOIN customers c ON c.id = sr.customer_id
    LEFT JOIN sales s ON s.id = sr.sale_id
    LEFT JOIN warehouses w ON w.id = sr.warehouse_id
    WHERE sr.id = ?`, [req.params.id]);
  if (!sr) return res.status(404).json({ error: 'Không tìm thấy phiếu trả hàng' });
  sr.items = all(`
    SELECT i.*, p.name AS product_name, p.sku
    FROM sale_return_items i JOIN products p ON p.id = i.product_id
    WHERE i.return_id = ?`, [sr.id]);
  res.json(sr);
});

/** Nhóm "không nhận đổi trả" của mặt hàng — dò cả nhóm cha, nhóm ông. */
function noReturnCategoryOf(productId) {
  let cat = get(`SELECT c.id, c.name, c.parent_id, c.no_return
                 FROM products p JOIN categories c ON c.id = p.category_id
                 WHERE p.id = ?`, [productId]);
  const seen = new Set();
  while (cat && !seen.has(cat.id)) {
    if (cat.no_return) return cat.name;
    seen.add(cat.id);
    cat = cat.parent_id
      ? get('SELECT id, name, parent_id, no_return FROM categories WHERE id = ?', [cat.parent_id])
      : null;
  }
  return null;
}

/**
 * Kho hàng lỗi. Chưa có thì tạo — hàng hỏng khách trả phải có chỗ để, và
 * chỗ đó không được là kho đang bán, nếu không màn hình bán hàng lại bán
 * món hỏng đó cho khách khác.
 */
export function ensureDefectWarehouse() {
  const w = get('SELECT id FROM warehouses WHERE is_defect = 1 AND active = 1 ORDER BY id LIMIT 1');
  if (w) return w.id;
  let code = 'LOI';
  for (let n = 2; get('SELECT id FROM warehouses WHERE code = ?', [code]); n++) code = `LOI${n}`;
  return Number(run(`INSERT INTO warehouses(code, name, is_default, active, is_defect)
                     VALUES(?, 'Kho hàng lỗi (không bán)', 0, 1, 1)`, [code]).lastInsertRowid);
}

/** Số tiền khách thực trả cho cả dòng hoá đơn (xem netUnitPrice). */
function netLineValue(sale, line) {
  const share = sale.subtotal > 0 ? Math.round(sale.discount * line.amount / sale.subtotal) : 0;
  const vat = sale.is_vat_invoice ? Math.round(line.amount * (Number(line.vat_rate) || 0) / 100) : 0;
  return line.amount - share + vat;
}

/**
 * Giá KHÁCH THỰC TRẢ cho một đơn vị trên dòng hoá đơn gốc.
 *
 * Không lấy đơn giá niêm yết: khách được giảm 10% thì trả hàng cũng chỉ
 * được hoàn 90%. Trước đây hoàn theo đơn giá gốc — khách mua giảm giá rồi
 * đem trả là lời ngay phần chênh, tiệm hoàn nhiều hơn số đã thu.
 *
 * Tính cả phần giảm giá toàn đơn chia theo tỷ lệ tiền của dòng, và thuế
 * GTGT nếu hoá đơn có xuất VAT. Phí giao hàng không hoàn.
 */
export function netUnitPrice(sale, line) {
  return line.qty > 0 ? Math.round(netLineValue(sale, line) / line.qty) : 0;
}

/** Mỗi dòng của hoá đơn đã được trả bao nhiêu (theo đơn vị của dòng). */
function returnedByLine(saleId, lines) {
  const done = new Map();
  for (const row of all(`
    SELECT sri.sale_item_id, sri.product_id, sri.unit_name, SUM(sri.qty) AS q
    FROM sale_return_items sri JOIN sale_returns sr ON sr.id = sri.return_id
    WHERE sr.sale_id = ?
    GROUP BY sri.sale_item_id, sri.product_id, sri.unit_name`, [saleId])) {
    /* Phiếu trả cũ (trước đợt 13) chưa ghi dòng gốc — gán vào dòng đầu tiên
       cùng mặt hàng, cùng đơn vị */
    const line = row.sale_item_id
      ? lines.find((l) => l.id === row.sale_item_id)
      : lines.find((l) => l.product_id === row.product_id && l.unit_name === row.unit_name);
    if (line) done.set(line.id, (done.get(line.id) || 0) + Number(row.q));
  }
  return done;
}

const REFUND_METHODS = ['cash', 'transfer', 'debt', 'voucher', 'salary', 'points'];

/**
 * Lập phiếu khách trả hàng. Dùng chung cho màn hình Hoá đơn và cho việc
 * đổi hàng tại quầy, nên tách khỏi tay xử lý HTTP.
 *
 * Trả về { id, code, total } — total là tiền hàng trả lại sau khi trừ phí.
 */
export function createSaleReturn(b) {
  const items = Array.isArray(b.items) ? b.items.filter((i) => Number(i.qty) > 0) : [];
  if (!items.length) throw badRequest('Phiếu trả hàng phải có ít nhất 1 mặt hàng');
  const policy = posPolicy();

  const sale = b.sale_id ? get('SELECT * FROM sales WHERE id = ?', [b.sale_id]) : null;
  if (b.sale_id && !sale) throw badRequest('Không tìm thấy hoá đơn gốc', 'SALE_NOT_FOUND');
  if (sale && sale.status !== 'done') throw badRequest(`Hoá đơn ${sale.code} đã bị huỷ`, 'SALE_CANCELLED');

  /* Quá hạn đổi trả thì chặn (tài liệu 02). Trả không hoá đơn thì không biết
     ngày mua nên không soát được — chỗ đó dựa vào lý do bắt buộc phải ghi. */
  if (sale && policy.returnDays > 0) {
    const age = get(`SELECT CAST(julianday('now','localtime') - julianday(?) AS INTEGER) AS d`, [sale.ts]).d;
    if (age > policy.returnDays) {
      throw badRequest(
        `Hoá đơn ${sale.code} mua cách đây ${age} ngày, đã quá hạn đổi trả ${policy.returnDays} ngày.`,
        'RETURN_EXPIRED');
    }
  }

  /* Trả theo hoá đơn: giá lấy từ hoá đơn gốc, KHÔNG tin giá gửi lên */
  if (sale) {
    const lines = all('SELECT * FROM sale_items WHERE sale_id = ? ORDER BY id', [sale.id]);
    const done = returnedByLine(sale.id, lines);
    for (const it of items) {
      const line = it.sale_item_id
        ? lines.find((l) => l.id === Number(it.sale_item_id))
        : lines.find((l) => l.product_id === Number(it.product_id) && l.unit_name === it.unit_name);
      if (!line) {
        throw badRequest(`Mặt hàng khách trả không có trong hoá đơn ${sale.code}.`, 'NOT_IN_SALE');
      }
      const already = done.get(line.id) || 0;
      const left = line.qty - already;
      if (Number(it.qty) > left + 1e-9) {
        throw badRequest(
          `"${line.name_snapshot}": hoá đơn ${sale.code} bán ${line.qty} ${line.unit_name}, `
          + `đã trả ${already}, chỉ còn trả được ${left}.`, 'RETURN_QTY_EXCEEDED');
      }
      it.sale_item_id = line.id;
      it.product_id = line.product_id;
      it.unit_name = line.unit_name;
      it.factor = line.factor;
      it.unit_cost = line.unit_cost;
      it.price = netUnitPrice(sale, line);
      /* Trả trọn dòng một lần thì lấy đúng số tiền của dòng, khỏi lệch vài
         đồng do làm tròn đơn giá */
      it._exact = already === 0 && Math.abs(Number(it.qty) - line.qty) < 1e-9
        ? netLineValue(sale, line) : null;
      done.set(line.id, already + Number(it.qty));
    }
  }

  /* Trả KHÔNG hoá đơn: không có gì kiểm chứng giá mua. Thu ngân chỉ được trả tối
     đa bằng giá niêm yết; cao hơn (hoặc món chưa có giá) thì quản lý duyệt PIN —
     không thì lập phiếu khống giá 9 triệu là rút được tiền két. */
  let approved = null;
  if (!sale) {
    normalizeLines(items);
    for (const it of items) {
      delete it.unit_cost;                 // giá vốn lấy của tiệm, không nhận từ máy khách
      const list = listPriceOf(it.product_id, it.unit_name, null);
      if (!b._actor || isApproverRole(b._actor.role) || Math.round(Number(it.price) || 0) <= (list ?? 0)) continue;
      approved = peekApproval(b.approval_token);
      if (!approved) {
        throw Object.assign(badRequest(
          `Trả hàng không có hoá đơn mà giá trả cao hơn giá niêm yết (${(list ?? 0).toLocaleString('vi-VN')} đ). `
          + 'Cần quản lý nhập mã PIN để duyệt.', 'RETURN_PRICE'), { needs_approval: true });
      }
    }
  }

  /* Nhóm hàng không nhận đổi trả. Soát SAU khi đã khớp dòng hoá đơn gốc: trả
     theo hoá đơn thì máy khách chỉ gửi số dòng (sale_item_id), còn mã mặt
     hàng phải lấy từ hoá đơn ra — soát trước là soát trên mã rỗng. */
  for (const it of items) {
    if (!Number(it.product_id)) {
      throw badRequest('Dòng trả hàng chưa chọn mặt hàng.', 'MISSING_PRODUCT');
    }
    const blocked = noReturnCategoryOf(it.product_id);
    if (blocked) {
      const p = get('SELECT name FROM products WHERE id = ?', [it.product_id]);
      throw badRequest(`"${p?.name || 'Mặt hàng'}" thuộc nhóm "${blocked}" — nhóm này không nhận đổi trả.`,
        'NO_RETURN_CATEGORY');
    }
  }

  const baseWarehouse = Number(b.warehouse_id) || sale?.warehouse_id
    || get('SELECT id FROM warehouses WHERE is_default = 1')?.id;
  const customerId = Number(b.customer_id) || sale?.customer_id || null;
  const method = REFUND_METHODS.includes(b.refund_method) ? b.refund_method : null;
  if (method === 'debt' && !customerId) {
    throw badRequest('Cấn trừ vào công nợ thì phải có khách hàng.', 'DEBT_NEEDS_CUSTOMER');
  }
  /* Hoàn vào lương (plan 28): chỉ hoá đơn gốc đã trả bằng lương */
  if (method === 'salary' && !(sale && sale.salary_amount > 0 && sale.salary_employee_id)) {
    throw badRequest('Chỉ hoá đơn trả bằng cách trừ vào lương mới hoàn lại vào lương được.', 'SALARY_REFUND_NOT_ALLOWED');
  }
  /* Hoàn vào điểm (mục IV.1): chỉ hoá đơn gốc đã trừ điểm. Khách trả bằng điểm
     thì hoàn lại bằng điểm, không moi tiền mặt ra khỏi két. */
  if (method === 'points' && !(sale && sale.points_used > 0)) {
    throw badRequest('Chỉ hoá đơn có trừ điểm tích luỹ mới hoàn lại vào điểm được.', 'POINTS_REFUND_NOT_ALLOWED');
  }

  return tx(() => {
    const defectWh = items.some((i) => i.condition === 'defect') ? ensureDefectWarehouse() : null;

    let subtotal = 0;
    for (const it of items) {
      it._amount = it._exact ?? Math.round(Number(it.qty) * Math.round(Number(it.price) || 0));
      subtotal += it._amount;
    }
    /* Phí đổi trả: cố định hoặc theo % giá trị hàng trả */
    const feeType = b.fee_type === 'percent' ? 'percent' : 'amount';
    const feePercent = feeType === 'percent' ? Math.max(0, Number(b.fee_percent) || 0) : 0;
    const fee = Math.min(subtotal, feeType === 'percent'
      ? Math.round(subtotal * feePercent / 100)
      : Math.max(0, Math.round(Number(b.fee) || 0)));
    const total = subtotal - fee;

    /* Tiền mặt / chuyển khoản mới chi ra quỹ. Cấn trừ nợ và phiếu đổi hàng
       thì không đụng tới quỹ. */
    const moneyBack = method === 'debt' || method === 'voucher' || method === 'salary' || method === 'points'
      ? 0
      : Math.min(Math.max(0, Math.round(Number(b.refunded) || 0)), Math.max(total, 0));
    const code = nextCode('sale_returns', 'TH');

    const info = run(`
      INSERT INTO sale_returns(code, ts, sale_id, customer_id, warehouse_id, user_id,
                               subtotal, fee, total, refunded, reason, note,
                               refund_method, fee_type, fee_percent)
      VALUES(?, COALESCE(?, datetime('now','localtime')), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [code, b.ts || null, sale?.id || null, customerId, baseWarehouse,
      b.user_id || null, subtotal, fee, total, moneyBack, b.reason || null,
      [b.note, approved && `Giá trả do ${approved.approver.full_name} duyệt`].filter(Boolean).join(' · ') || null,
      method, feeType, feePercent]);
    const returnId = Number(info.lastInsertRowid);

    for (const it of items) {
      const factor = Number(it.factor) || 1;
      const unitCost = Number(it.unit_cost) || costOf(it.product_id);
      const condition = it.condition === 'defect' ? 'defect' : 'good';
      /* Hàng đạt chuẩn về kho đang bán; hàng lỗi vào kho hàng lỗi, không bán */
      const wh = condition === 'defect' ? defectWh : baseWarehouse;
      run(`INSERT INTO sale_return_items(return_id, product_id, unit_id, unit_name, factor, qty, price,
                                         unit_cost, amount, sale_item_id, condition, warehouse_id)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [returnId, it.product_id, resolveUnitId(it.product_id, it.unit_id, it.unit_name),
        it.unit_name, factor, Number(it.qty),
        Math.round(Number(it.price) || 0), unitCost, it._amount,
        it.sale_item_id || null, condition, wh]);
      moveStock({
        productId: it.product_id, warehouseId: wh, qtyChange: Number(it.qty) * factor,
        unitCost, refType: 'sale_return', refId: returnId, refCode: code,
        note: condition === 'defect'
          ? `Khách trả ${it.qty} ${it.unit_name} — hàng lỗi, không bán`
          : `Khách trả ${it.qty} ${it.unit_name}`,
        ts: b.ts || null,
      });
    }

    const cust = customerId ? get('SELECT name FROM customers WHERE id = ?', [customerId]) : null;
    let voucher = null;
    if (moneyBack > 0) {
      const accountId = Number(b.account_id)
        || (method === 'transfer' ? (defaultCashAccount('bank') || defaultCashAccount('cash')) : defaultCashAccount());
      if (accountId) addCashTx({
        accountId, direction: 'out', amount: moneyBack, category: 'sale_return',
        partnerType: 'customer', partnerId: customerId,
        partnerName: cust?.name || 'Khách lẻ',
        refType: 'sale_return', refId: returnId, refCode: code,
        userId: b.user_id || null,
        note: `Hoàn tiền trả hàng ${code}`, ts: b.ts || null,
      });
    }
    /* Hoàn vào lương theo đúng giá khách thực trả của phần hàng trả (PAY-404),
       không vượt số đã trừ lương của hoá đơn gốc */
    if (method === 'salary' && total > 0) {
      const used = get('SELECT COALESCE(SUM(salary_refund), 0) AS n FROM sale_returns WHERE sale_id = ? AND id <> ?',
        [sale.id, returnId]).n;
      const room = Math.max(0, sale.salary_amount - used);
      if (total > room) {
        const vnd = (v) => Math.round(v).toLocaleString('vi-VN');
        throw badRequest(`Hoá đơn ${sale.code} trừ lương ${vnd(sale.salary_amount)} đ`
          + `${used ? `, đã hoàn vào lương ${vnd(used)} đ` : ''} — chỉ hoàn vào lương được tối đa ${vnd(room)} đ.`,
        'SALARY_REFUND_EXCEEDED');
      }
      run('UPDATE sale_returns SET salary_refund = ? WHERE id = ?', [total, returnId]);
      reverseSalePurchase({
        employeeId: sale.salary_employee_id, amount: total, refType: 'sale_return', refId: returnId, refCode: code,
        saleCode: sale.code, userId: b.user_id || null, reason: `Trả hàng ${code} của hoá đơn ${sale.code}`,
      });
    }
    /* Thu hồi điểm đã tích của phần hàng khách trả lại (tài liệu 02, mục 23).
       Tính theo tỉ lệ giá trị hàng trả trên tiền hàng của hoá đơn gốc, và không
       bao giờ thu quá số điểm hoá đơn đó đã cộng. */
    if (sale && customerId && sale.points_earned > 0 && subtotal > 0) {
      const consignAmt = get('SELECT COALESCE(SUM(amount), 0) AS n FROM sale_consign_items WHERE sale_id = ?',
        [sale.id]).n;
      const earnedOn = Math.max(1, sale.subtotal - sale.discount - consignAmt);
      const took = get(`SELECT COALESCE(SUM(points_revoked), 0) AS n FROM sale_returns
                        WHERE sale_id = ? AND id <> ?`, [sale.id, returnId]).n;
      const room = Math.max(0, sale.points_earned - took);
      const take = Math.min(room, Math.round(sale.points_earned * subtotal / earnedOn));
      if (take > 0) {
        run('UPDATE sale_returns SET points_revoked = ? WHERE id = ?', [take, returnId]);
        revokePoints({
          customerId, points: take, refType: 'sale_return', refId: returnId, refCode: code,
          userId: b.user_id || null, note: `Trả hàng ${code} của hoá đơn ${sale.code}`, ts: b.ts || null,
        });
      }
    }
    /* Hoàn lại điểm khách đã dùng, không vượt số điểm hoá đơn gốc đã trừ */
    if (method === 'points' && total > 0) {
      const cfg = loyaltyConfig();
      if (cfg.value <= 0) throw badRequest('Chưa khai 1 điểm đổi được bao nhiêu tiền.', 'POINTS_NO_VALUE');
      const gave = get(`SELECT COALESCE(SUM(points_refund), 0) AS n FROM sale_returns
                        WHERE sale_id = ? AND id <> ?`, [sale.id, returnId]).n;
      const room = Math.max(0, sale.points_used - gave);
      const want = Math.floor(total / cfg.value);
      if (want <= 0) {
        throw badRequest(`Tiền trả lại ${Math.round(total).toLocaleString('vi-VN')} đ chưa đủ 1 điểm.`,
          'POINTS_REFUND_TOO_SMALL');
      }
      if (want > room) {
        throw badRequest(`Hoá đơn ${sale.code} chỉ trừ ${sale.points_used} điểm`
          + `${gave ? `, đã hoàn ${gave} điểm` : ''} — hoàn lại tối đa ${room} điểm `
          + `(${(room * cfg.value).toLocaleString('vi-VN')} đ). Phần khách trả bằng tiền thì lập phiếu trả riêng, hoàn bằng tiền.`,
        'POINTS_REFUND_EXCEEDED');
      }
      run('UPDATE sale_returns SET points_refund = ? WHERE id = ?', [want, returnId]);
      refundPoints({
        customerId, points: want, money: want * cfg.value,
        refType: 'sale_return', refId: returnId, refCode: code,
        userId: b.user_id || null, note: `Hoàn điểm khi trả hàng ${code}`, ts: b.ts || null,
      });
    }
    if (method === 'voucher' && total > 0) {
      voucher = createVoucher({
        amount: total, customerId, sourceType: 'sale_return', sourceId: returnId, sourceCode: code,
        userId: b.user_id || null, note: `Cấp khi trả hàng ${code}`,
      });
      run('UPDATE sale_returns SET voucher_id = ? WHERE id = ?', [voucher.id, returnId]);
    }
    return {
      id: returnId, code, total, subtotal, fee, refunded: moneyBack,
      refund_method: method, voucher, defect_warehouse_id: defectWh, approved: !!approved,
    };
  });
}

r.post('/sale-returns', (req, res) => {
  try {
    const out = createSaleReturn({ ...req.body, _actor: req.user ?? null });
    if (out.approved) consumeApproval(req.body?.approval_token);
    res.json(out);
  } catch (e) {
    res.status(e.status || 400).json({
      error: e.message, code: e.code, needs_approval: e.needs_approval === true,
    });
  }
});

/* ==================================================================== *
 * ĐỔI HÀNG TẠI QUẦY
 *
 * Khách trả món cũ rồi lấy món khác. Phần mềm làm hai chứng từ nối với
 * nhau — một phiếu trả hàng và một hoá đơn mới — rồi bù trừ tiền:
 *
 *   tiền hàng trả lại  >=  tiền hàng mới  ->  tiệm hoàn phần chênh
 *   tiền hàng trả lại  <   tiền hàng mới  ->  khách bù phần chênh
 *
 * Phần bù trừ KHÔNG chạy qua quỹ, vì tiền đó chưa từng ra vào két. Chỉ
 * phần chênh lệch thật sự mới ghi thu hoặc chi.
 * ==================================================================== */

r.post('/sale-exchanges', (req, res) => {
  /* _actor gắn sau khi trải thân yêu cầu — máy khách không tự khai quyền được */
  const b = { ...req.body, _actor: req.user ?? null };
  const backItems = Array.isArray(b.return_items) ? b.return_items.filter((i) => Number(i.qty) > 0) : [];
  const newItems = Array.isArray(b.new_items) ? b.new_items.filter((i) => Number(i.qty) > 0) : [];
  if (!backItems.length) {
    return res.status(400).json({ error: 'Chưa chọn món khách trả lại' });
  }
  const method = REFUND_METHODS.includes(b.refund_method) ? b.refund_method : 'cash';
  if (method === 'salary') {
    return res.status(400).json({
      error: 'Đổi hàng không hoàn vào lương được — lập phiếu trả hàng riêng rồi bán hoá đơn mới.',
      code: 'SALARY_EXCHANGE',
    });
  }

  try {
    const out = tx(() => {
      const ret = createSaleReturn({
        ts: b.ts || null,
        sale_id: b.sale_id || null,
        customer_id: b.customer_id || null,
        warehouse_id: b.warehouse_id,
        user_id: b.user_id || null,
        items: backItems,
        fee: b.fee || 0,
        fee_type: b.fee_type,
        fee_percent: b.fee_percent,
        refunded: 0,          // chưa hoàn vội, còn chờ bù trừ bên dưới
        reason: b.reason || 'Đổi hàng',
        note: b.note || null,
        approval_token: b.approval_token,
        _actor: b._actor,
      });
      const credit = Math.max(0, ret.total);   // A trừ phí: tiền khách được trừ
      const customerId = get('SELECT customer_id FROM sale_returns WHERE id = ?', [ret.id]).customer_id;
      const cust = customerId ? get('SELECT name FROM customers WHERE id = ?', [customerId]) : null;
      const partnerName = cust?.name || 'Khách lẻ';

      /**
       * Tiệm còn nợ khách một khoản sau bù trừ: trả bằng cách nào.
       *   cash / transfer  chi ra quỹ
       *   debt             trừ vào công nợ cũ của khách, không chi tiền
       *   voucher          cấp phiếu đổi hàng, không chi tiền — tránh hụt két
       */
      const settle = (amount, exchangeSaleId) => {
        if (amount <= 0) return { refunded: 0 };
        if (method === 'debt') {
          if (!customerId) throw badRequest('Cấn trừ vào công nợ thì phải có khách hàng.', 'DEBT_NEEDS_CUSTOMER');
          run('UPDATE sale_returns SET refund_method = ?, debt_offset = ? WHERE id = ?', ['debt', amount, ret.id]);
          return { refunded: 0, debt_offset: amount };
        }
        if (method === 'voucher') {
          const v = createVoucher({
            amount, customerId, sourceType: 'sale_return', sourceId: ret.id, sourceCode: ret.code,
            userId: b.user_id || null,
            note: exchangeSaleId ? `Tiền thừa khi đổi hàng ${ret.code}` : `Cấp khi trả hàng ${ret.code}`,
          });
          run('UPDATE sale_returns SET refund_method = ?, voucher_id = ? WHERE id = ?', ['voucher', v.id, ret.id]);
          return { refunded: 0, voucher: v };
        }
        const accountId = Number(b.account_id)
          || (method === 'transfer' ? (defaultCashAccount('bank') || defaultCashAccount('cash')) : defaultCashAccount());
        if (accountId) addCashTx({
          accountId, direction: 'out', amount, category: 'sale_return',
          partnerType: 'customer', partnerId: customerId, partnerName,
          refType: 'sale_return', refId: ret.id, refCode: ret.code, userId: b.user_id || null,
          note: exchangeSaleId ? `Hoàn phần chênh khi đổi hàng ${ret.code}` : `Hoàn tiền trả hàng ${ret.code}`,
          ts: b.ts || null,
        });
        run('UPDATE sale_returns SET refunded = ?, refund_method = ? WHERE id = ?', [amount, method, ret.id]);
        return { refunded: amount };
      };

      // Không lấy món mới nào: thành phiếu trả hàng thường
      if (!newItems.length) {
        /* Hoàn tiền mặt thì cho hoàn bớt (b.refund). Không truyền thì hoàn hết.
           Phải kiểm tra trước khi ép kiểu: Number(undefined) ra NaN mà ?? không
           bắt NaN, nên "Number(b.refund) ?? credit" ra NaN và khách không được
           hoàn đồng nào. */
        const asked = b.refund === undefined || b.refund === null || b.refund === ''
          || Number.isNaN(Number(b.refund))
          ? credit
          : Math.round(Number(b.refund));
        const amount = method === 'cash' || method === 'transfer'
          ? Math.max(0, Math.min(asked, credit)) : credit;
        const done = settle(amount, null);
        return {
          return_id: ret.id, return_code: ret.code, credit,
          sale_id: null, sale_code: null, sale_total: 0,
          customer_pays: 0, shop_refunds: done.refunded || 0,
          refund_method: method, voucher: done.voucher || null, debt_offset: done.debt_offset || 0,
        };
      }

      const paidExtra = Math.round(Number(b.paid) || 0);
      // Lập hoá đơn mới trước để biết tổng chính xác, rồi mới chia tiền
      const sale = createSale({
        ts: b.ts || null,
        customer_id: customerId,
        warehouse_id: b.warehouse_id,
        price_list_id: b.price_list_id || null,
        user_id: b.user_id || null,
        items: newItems,
        discount_type: b.discount_type || 'amount',
        discount: b.discount || 0,
        discount_percent: b.discount_percent || 0,
        is_vat_invoice: b.is_vat_invoice ? 1 : 0,
        /* Báo trước phần sẽ bù trừ để soát hạn mức nợ cho đúng. Tiền này
           không vào quỹ (cash_amount và transfer_amount đều 0); số đã trả
           của hoá đơn ghi lại chính xác ngay bên dưới. */
        paid: credit + paidExtra,
        received: 0,
        payment_method: b.payment_method || 'cash',
        cash_amount: 0,
        transfer_amount: 0,
        note: `Đổi hàng theo phiếu ${ret.code}${b.note ? ' — ' + b.note : ''}`,
        approval_token: b.approval_token,
        _actor: b._actor,
        _exchange: true,
      });

      const used = Math.min(credit, sale.total);          // phần bù trừ
      const customerPays = Math.max(0, sale.total - credit);
      const shopOwes = Math.max(0, credit - sale.total);

      // Ghi nhận phần bù trừ + phần khách trả thêm vào hoá đơn mới
      const cashIn = Math.min(paidExtra, customerPays);
      run('UPDATE sales SET paid = ? WHERE id = ?', [used + cashIn, sale.id]);
      /* Nối phiếu trả với hoá đơn mới: công nợ dựa vào mối nối này để KHÔNG
         trừ nợ thêm lần nữa phần đã bù vào hoá đơn mới. Thiếu mối nối là
         khách vừa được trừ tiền hàng mới, vừa được trừ nợ — tính hai lần. */
      run('UPDATE sale_returns SET exchange_sale_id = ? WHERE id = ?', [sale.id, ret.id]);

      const accountId = Number(b.account_id) || defaultCashAccount();
      if (cashIn > 0 && accountId) {
        const isTransfer = b.payment_method === 'transfer';
        run('UPDATE sales SET cash_amount = ?, transfer_amount = ? WHERE id = ?',
          [isTransfer ? 0 : cashIn, isTransfer ? cashIn : 0, sale.id]);
        addCashTx({
          accountId, direction: 'in', amount: cashIn, category: 'sale',
          partnerType: 'customer', partnerId: customerId, partnerName,
          refType: 'sale', refId: sale.id, refCode: sale.code, userId: b.user_id || null,
          note: `Khách bù thêm khi đổi hàng ${sale.code}`, ts: b.ts || null,
        });
      }
      const done = settle(shopOwes, sale.id);

      return {
        return_id: ret.id, return_code: ret.code, credit,
        sale_id: sale.id, sale_code: sale.code, sale_total: sale.total,
        applied: used,
        customer_pays: customerPays,
        paid_now: cashIn,
        still_owed: Math.max(0, customerPays - cashIn),
        shop_refunds: done.refunded || 0,
        refund_method: shopOwes > 0 ? method : null,
        voucher: done.voucher || null,
        debt_offset: done.debt_offset || 0,
        approved_by: sale.approved_by || null,
      };
    });
    if (out.approved_by) consumeApproval(b.approval_token);
    res.json(out);
  } catch (e) {
    res.status(e.status || 400).json({
      error: e.message, code: e.code, needs_approval: e.needs_approval === true,
    });
  }
});

/* ==================================================================== */
/* Hoá đơn tạm — lưu dở trên máy chủ, mọi máy trong tiệm mở tiếp được    */
/* ==================================================================== */

r.get('/drafts', (req, res) => {
  res.json(all(`
    SELECT d.id, d.code, d.ts, d.updated_at, d.title, d.tab_no, d.customer_id, d.total, d.item_count,
           d.warehouse_id, d.price_list_id,
           c.name AS customer_name, u.full_name AS user_name,
           /* Người mua hộ + số món mua hộ nằm trong payload (plan 31, 1.2b) —
              đọc thẳng bằng json_extract, khỏi thêm cột */
           CASE WHEN json_valid(d.payload) THEN json_extract(d.payload, '$.buyer.name') END AS buyer_name,
           CASE WHEN json_valid(d.payload) THEN json_extract(d.payload, '$.buyer.phone') END AS buyer_phone,
           CASE WHEN json_valid(d.payload)
                THEN COALESCE(json_array_length(d.payload, '$.consign'), 0) ELSE 0 END AS consign_count
    FROM draft_sales d
    LEFT JOIN customers c ON c.id = d.customer_id
    LEFT JOIN users u ON u.id = d.user_id
    ORDER BY d.updated_at DESC LIMIT 100`));
});

r.get('/drafts/:id', (req, res) => {
  const d = get('SELECT * FROM draft_sales WHERE id = ?', [req.params.id]);
  if (!d) return res.status(404).json({ error: 'Không tìm thấy hoá đơn tạm' });
  try { d.payload = JSON.parse(d.payload); } catch { d.payload = null; }
  res.json(d);
});

/** Lưu mới hoặc ghi đè hoá đơn tạm (truyền id để ghi đè). */
r.post('/drafts', (req, res) => {
  const b = req.body;
  const payload = JSON.stringify(b.payload ?? {});
  const total = Math.round(Number(b.total) || 0);
  const itemCount = Number(b.item_count) || 0;
  /* Số "Đơn Hàng X" — giữ lại để tab mới mở trên màn hình bán hàng không lấy
     trùng số với một đơn đang lưu tạm (tài liệu 01) */
  const tabNo = Number(b.tab_no) > 0 ? Math.round(Number(b.tab_no)) : null;

  if (b.id) {
    const exists = get('SELECT id FROM draft_sales WHERE id = ?', [b.id]);
    if (exists) {
      run(`UPDATE draft_sales SET title = ?, tab_no = ?, customer_id = ?, user_id = ?, warehouse_id = ?,
             price_list_id = ?, total = ?, item_count = ?, payload = ?,
             updated_at = datetime('now','localtime')
           WHERE id = ?`,
        [b.title || null, tabNo, b.customer_id || null, b.user_id || null, b.warehouse_id || null,
          b.price_list_id || null, total, itemCount, payload, b.id]);
      return res.json(get('SELECT id, code, title, tab_no, updated_at FROM draft_sales WHERE id = ?', [b.id]));
    }
  }
  const code = nextCode('draft_sales', 'HDT');
  const info = run(`
    INSERT INTO draft_sales(code, title, tab_no, customer_id, user_id, warehouse_id, price_list_id,
                            total, item_count, payload)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [code, b.title || null, tabNo, b.customer_id || null, b.user_id || null, b.warehouse_id || null,
      b.price_list_id || null, total, itemCount, payload]);
  res.json(get('SELECT id, code, title, tab_no, updated_at FROM draft_sales WHERE id = ?',
    [Number(info.lastInsertRowid)]));
});

r.delete('/drafts/:id', (req, res) => {
  run('DELETE FROM draft_sales WHERE id = ?', [req.params.id]);
  res.json({ ok: true });
});

/* ==================================================================== */
/* Giá bán 3 lần gần nhất cho một khách — để khỏi báo lệch giá lần trước */
/* ==================================================================== */

r.get('/price-history', (req, res) => {
  const { customer_id, product_id, limit = 3 } = req.query;
  if (!customer_id || !product_id) {
    return res.status(400).json({ error: 'Thiếu khách hàng hoặc mặt hàng.' });
  }
  res.json(all(`
    SELECT s.code, s.ts, si.unit_name, si.qty, si.price, si.discount,
           si.discount_type, si.discount_percent, si.amount
    FROM sale_items si
    JOIN sales s ON s.id = si.sale_id
    WHERE s.customer_id = ? AND si.product_id = ? AND s.status = 'done'
    ORDER BY s.id DESC LIMIT ${Number(limit)}`, [customer_id, product_id]));
});

/** Giá gần nhất của TẤT CẢ mặt hàng cho một khách — gọi 1 lần khi chọn khách. */
r.get('/price-history/:customerId/all', (req, res) => {
  const rows = all(`
    SELECT si.product_id, si.unit_name, si.qty, si.price, s.ts, s.code
    FROM sale_items si
    JOIN sales s ON s.id = si.sale_id
    WHERE s.customer_id = ? AND s.status = 'done'
    ORDER BY s.id DESC LIMIT 900`, [req.params.customerId]);
  // Gom tối đa 3 lần gần nhất cho mỗi mặt hàng
  const byProduct = {};
  for (const r2 of rows) {
    const list = byProduct[r2.product_id] || (byProduct[r2.product_id] = []);
    if (list.length < 3) list.push(r2);
  }
  res.json(byProduct);
});

/* ==================================================================== */
/* Thông tin nhanh của khách khi chọn ở màn hình bán hàng                */
/* ==================================================================== */

r.get('/customers/:id/quick', (req, res) => {
  const c = get(`
    SELECT c.id, c.code, c.name, c.phone, c.address, c.debt_limit, c.opening_debt,
           c.note, pl.name AS price_list_name
    FROM customers c LEFT JOIN price_lists pl ON pl.id = c.price_list_id
    WHERE c.id = ?`, [req.params.id]);
  if (!c) return res.status(404).json({ error: 'Không tìm thấy khách hàng' });

  c.debt = customerDebt(c.id);
  c.over_limit = c.debt_limit > 0 && c.debt > c.debt_limit;
  /* Điểm tích luỹ (mục IV.1): quầy chọn khách là biết ngay còn bao nhiêu điểm */
  c.points = pointsBalance(c.id);
  c.points_config = { ...loyaltyConfig(), period: pointsPeriod() };
  c.recent_sales = all(`
    SELECT s.id, s.code, s.ts, s.total, s.paid, s.payment_method,
           (s.total - s.paid) AS remaining,
           (SELECT COUNT(*) FROM sale_items si WHERE si.sale_id = s.id) AS item_count
    FROM sales s
    WHERE s.customer_id = ? AND s.status = 'done'
    ORDER BY s.id DESC LIMIT 10`, [c.id]);
  /* Hoá đơn còn nợ theo từng hoá đơn, cũ nhất trước (FIFO) */
  c.unpaid_bills = (debtBreakdown(c.id)?.invoices || [])
    .filter((i) => i.remaining > 0)
    .slice(0, 20)
    .map((i) => ({
      id: i.id, code: i.code, ts: i.ts, total: i.total, paid: i.paid,
      remaining: i.remaining, age_days: i.age_days,
    }));
  c.top_products = all(`
    SELECT si.product_id, si.name_snapshot AS name, si.unit_name,
           SUM(si.qty) AS qty, MAX(s.ts) AS last_ts
    FROM sale_items si JOIN sales s ON s.id = si.sale_id
    WHERE s.customer_id = ? AND s.status = 'done'
    GROUP BY si.product_id, si.unit_name
    ORDER BY qty DESC LIMIT 8`, [c.id]);
  const agg = get(`
    SELECT COALESCE(SUM(total), 0) AS total, COUNT(*) AS n, MAX(ts) AS last_ts
    FROM sales WHERE customer_id = ? AND status = 'done'`, [c.id]);
  c.total_spent = agg.total;
  c.order_count = agg.n;
  c.last_order = agg.last_ts;
  res.json(c);
});

/* ==================================================================== */
/* Cập nhật trạng thái giao hàng                                        */
/* ==================================================================== */

/**
 * Hai vòng đời TÁCH RỜI của một đơn giao (tài liệu 04):
 *
 *   Chặng giao     pending    Chờ lấy hàng
 *   (delivery_     shipping   Đang giao hàng
 *    status)       delivered  Giao thành công
 *                  failed     Thất bại / chuyển hoàn
 *
 *   Tiền thu hộ    pending    Chờ đối soát COD
 *   (cod_status)   collected  Đã thu tiền thành công
 *                  cancelled  Giao thất bại, không thu
 *
 * Đợt 11 gộp tiền vào chặng giao ("đã thu tiền" là chặng cuối). Tách ra vì
 * hai việc xảy ra ở hai chỗ: hàng tới tay khách là việc của người giao,
 * tiền về két là việc đối soát — đơn giao thành công hôm nay có khi tuần
 * sau người giao mới nộp tiền. Tiền nộp về đi qua PUT /sales/:id/cod.
 */
export const DELIVERY_STATUSES = ['pending', 'shipping', 'delivered', 'failed'];

/** Cột mốc thời gian của từng chặng, để biết đơn đi mấy ngày rồi. */
const STAMP_OF = { shipping: 'shipped_at', delivered: 'delivered_at' };

/** Danh sách đơn giao — bảng theo dõi ở quầy. */
r.get('/deliveries', (req, res) => {
  const { status = '', cod = '', q = '', carrier_id, from, to, active } = req.query;
  const where = ['s.delivery_status IS NOT NULL', "s.status = 'done'"];
  const params = [];
  if (status) { where.push('s.delivery_status = ?'); params.push(status); }
  if (cod) { where.push('s.cod_status = ?'); params.push(cod); }
  /* "Chưa xong" = hàng chưa tới tay khách, HOẶC tới rồi mà tiền thu hộ chưa
     về. Đơn giao thành công mà còn chờ đối soát vẫn phải trông, không thì
     tiền nằm ở người giao cả tuần mà không ai nhắc. */
  if (active === '1') {
    where.push(`(s.delivery_status IN ('pending','shipping')
                 OR (s.cod_status = 'pending' AND s.delivery_status <> 'failed'))`);
  }
  if (carrier_id) { where.push('s.carrier_id = ?'); params.push(carrier_id); }
  if (from) { where.push('date(s.ts) >= date(?)'); params.push(from); }
  if (to) { where.push('date(s.ts) <= date(?)'); params.push(to); }
  if (q.trim()) {
    where.push(`(s.code LIKE ? OR s.delivery_name LIKE ? OR s.delivery_phone LIKE ?
                 OR s.delivery_address LIKE ? OR s.tracking_code LIKE ? OR s.shipper_name LIKE ?
                 OR s.shipper_phone LIKE ?)`);
    const like = `%${q.trim()}%`;
    params.push(like, like, like, like, like, like, like);
  }
  const w = 'WHERE ' + where.join(' AND ');
  const { page, size, offset } = pageParams(req.query, 20);

  const agg = get(`
    SELECT COUNT(*) AS n,
           COALESCE(SUM(CASE WHEN s.cod_status = 'pending' AND s.delivery_status <> 'failed'
                             THEN s.cod_amount - s.cod_collected END), 0) AS pending_money
    FROM sales s ${w}`, params);

  const rows = all(`
    SELECT s.id, s.code, s.ts, s.total, s.paid, s.ship_fee, s.ship_payer,
           s.shipper_fee, s.ship_weight, s.ship_size, s.shipper_paid_tx_id,
           s.delivery_status, s.delivery_name, s.delivery_phone, s.delivery_address,
           s.tracking_code, s.delivery_note,
           s.shipper_name, s.shipper_phone, s.shipper_user_id, su.full_name AS shipper_user_name,
           s.shipped_at, s.delivered_at, s.collected_at,
           s.cod_amount, s.cod_collected, s.cod_status,
           CASE WHEN s.cod_status = 'pending' THEN s.cod_amount - s.cod_collected ELSE 0 END AS cod_left,
           s.carrier_id, ca.name AS carrier_name,
           c.name AS customer_name, c.phone AS customer_phone,
           u.full_name AS user_name,
           CAST(julianday('now','localtime') - julianday(s.ts) AS INTEGER) AS days_out
    FROM sales s
    LEFT JOIN carriers ca ON ca.id = s.carrier_id
    LEFT JOIN customers c ON c.id = s.customer_id
    LEFT JOIN users u ON u.id = s.user_id
    LEFT JOIN users su ON su.id = s.shipper_user_id
    ${w}
    ORDER BY s.id DESC LIMIT ${size} OFFSET ${offset}`, params);

  /* Đếm theo từng chặng và từng trạng thái tiền — con số trên các thẻ lọc */
  const counts = {};
  for (const row of all(`
    SELECT s.delivery_status AS st, COUNT(*) AS n FROM sales s
    WHERE s.delivery_status IS NOT NULL AND s.status = 'done'
    GROUP BY s.delivery_status`)) counts[row.st] = row.n;
  const codCounts = {};
  for (const row of all(`
    SELECT s.cod_status AS st, COUNT(*) AS n FROM sales s
    WHERE s.delivery_status IS NOT NULL AND s.status = 'done' AND s.cod_status IS NOT NULL
    GROUP BY s.cod_status`)) codCounts[row.st] = row.n;

  res.json({
    rows, total: agg.n, page, page_size: size,
    counts, cod_counts: codCounts, pending_money: agg.pending_money,
  });
});

/**
 * Đổi chặng giao hàng. KHÔNG đụng tới tiền — tiền đi qua PUT /sales/:id/cod.
 *
 * Giao thất bại thì huỷ khoản thu hộ (khách không nhận hàng thì không có gì
 * để thu). Hàng quay về KHÔNG tự cộng lại kho: hoá đơn vẫn còn đó, người có
 * quyền huỷ hoá đơn phải huỷ để nhập lại kho — việc đó sinh chứng từ riêng,
 * không để một cú đổi trạng thái âm thầm làm thay.
 */
r.put('/sales/:id/delivery', (req, res) => {
  const b = req.body;
  const sale = get('SELECT * FROM sales WHERE id = ?', [req.params.id]);
  if (!sale) return res.status(404).json({ error: 'Không tìm thấy hoá đơn' });
  if (sale.status !== 'done') return res.status(400).json({ error: `Hoá đơn ${sale.code} đã bị huỷ` });

  const next = b.delivery_status === undefined ? sale.delivery_status : (b.delivery_status || null);
  if (next && !DELIVERY_STATUSES.includes(next)) {
    return res.status(400).json({
      error: `Chặng giao hàng không hợp lệ: ${next}. `
        + 'Tiền thu hộ đối soát ở mục riêng, không còn là một chặng giao.',
    });
  }
  if (next === 'failed' && sale.cod_collected > 0) {
    return res.status(400).json({
      error: `Người giao đã nộp về ${sale.cod_collected.toLocaleString('vi-VN')} đ tiền thu hộ của đơn này. `
        + 'Hoàn lại số tiền đó trước rồi mới đánh dấu giao thất bại.',
    });
  }

  try {
    const out = tx(() => {
      const changed = next !== sale.delivery_status;
      const stamp = changed && STAMP_OF[next] ? STAMP_OF[next] : null;

      /* Giữ nguyên trường nào không gửi lên — màn hình theo dõi chỉ đổi
         chặng, không nên xoá mất mã vận đơn đã nhập từ trước. */
      const keep = (v, old) => (v === undefined ? old : (v || null));

      run(`UPDATE sales SET delivery_status = ?, tracking_code = ?, carrier_id = ?,
             delivery_note = ?, shipper_name = ?, shipper_user_id = ?, shipper_phone = ?,
             shipper_fee = ?, ship_weight = ?, ship_size = ?
             ${stamp ? `, ${stamp} = COALESCE(${stamp}, datetime('now','localtime'))` : ''}
           WHERE id = ?`,
      [next, keep(b.tracking_code, sale.tracking_code), keep(b.carrier_id, sale.carrier_id),
        keep(b.delivery_note, sale.delivery_note), keep(b.shipper_name, sale.shipper_name),
        keep(b.shipper_user_id, sale.shipper_user_id), keep(b.shipper_phone, sale.shipper_phone),
        b.shipper_fee === undefined ? sale.shipper_fee : Math.max(0, Math.round(Number(b.shipper_fee) || 0)),
        b.ship_weight === undefined ? sale.ship_weight : Math.max(0, Number(b.ship_weight) || 0),
        keep(b.ship_size, sale.ship_size),
        sale.id]);

      /* Giao xong là tiền xe ra khỏi két ngay (yêu cầu 28/09, mục I.2). Trước đây
         số tiền này chỉ nằm trên hoá đơn để cuối ca đối chiếu bằng tay, nên quỹ thật
         với quỹ trên máy lệch nhau đúng bằng tiền xe đã trả. */
      const fee = b.shipper_fee === undefined
        ? sale.shipper_fee : Math.max(0, Math.round(Number(b.shipper_fee) || 0));
      if (changed && next === 'delivered' && fee > 0 && !sale.shipper_paid_tx_id) {
        const acc = Number(b.ship_account_id) || defaultCashAccount();
        if (!acc) throw Object.assign(new Error('Chưa thiết lập quỹ tiền để chi tiền xe.'), { status: 400 });
        const who = b.shipper_name || sale.shipper_name
          || get('SELECT full_name FROM users WHERE id = ?', [sale.shipper_user_id])?.full_name
          || get('SELECT name FROM carriers WHERE id = ?', [sale.carrier_id])?.name
          || 'người giao hàng';
        const cash = addCashTx({
          accountId: acc,
          direction: 'out',
          amount: fee,
          category: 'shipper_out',
          partnerType: sale.carrier_id ? 'carrier' : null,
          partnerId: sale.carrier_id || null,
          partnerName: who,
          refType: 'sale_delivery',
          refId: sale.id,
          refCode: sale.code,
          userId: b.user_id || req.user?.id || null,
          note: `Tiền xe giao đơn ${sale.code} — ${who}`,
        });
        run('UPDATE sales SET shipper_paid_tx_id = ? WHERE id = ?', [cash.id, sale.id]);
      }
      /* Bấm nhầm "đã giao" rồi sửa lại: ghi phiếu thu hoàn tiền xe, giữ nguyên phiếu
         chi cũ để còn dấu vết, và bỏ đánh dấu để lần giao sau chi lại được. */
      if (changed && sale.delivery_status === 'delivered' && next !== 'delivered'
          && sale.shipper_paid_tx_id) {
        const old = get('SELECT * FROM cash_transactions WHERE id = ?', [sale.shipper_paid_tx_id]);
        if (old) {
          addCashTx({
            accountId: old.account_id,
            direction: 'in',
            amount: old.amount,
            category: 'shipper_out',
            partnerType: old.partner_type,
            partnerId: old.partner_id,
            partnerName: old.partner_name,
            refType: 'sale_delivery',
            refId: sale.id,
            refCode: sale.code,
            userId: b.user_id || req.user?.id || null,
            note: `Hoàn tiền xe đơn ${sale.code} — bỏ đánh dấu đã giao (phiếu ${old.code})`,
          });
        }
        run('UPDATE sales SET shipper_paid_tx_id = NULL WHERE id = ?', [sale.id]);
      }

      if (changed && next === 'failed' && sale.cod_status === 'pending') {
        run("UPDATE sales SET cod_status = 'cancelled' WHERE id = ?", [sale.id]);
      }
      /* Lỡ tay đánh thất bại rồi sửa lại: khôi phục khoản thu hộ */
      if (changed && sale.delivery_status === 'failed' && next !== 'failed'
          && sale.cod_status === 'cancelled' && sale.cod_amount > sale.cod_collected) {
        run("UPDATE sales SET cod_status = 'pending' WHERE id = ?", [sale.id]);
      }
      return { ok: true, sale: get('SELECT * FROM sales WHERE id = ?', [sale.id]) };
    });
    res.json(out);
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message });
  }
});

/** Một đơn giao kèm danh sách hàng — để in phiếu giao cho shipper. */
r.get('/deliveries/:id', (req, res) => {
  const sale = get(`
    SELECT s.*, c.name AS customer_name, c.phone AS customer_phone,
           ca.name AS carrier_name, u.full_name AS user_name, su.full_name AS shipper_user_name
    FROM sales s
    LEFT JOIN customers c ON c.id = s.customer_id
    LEFT JOIN carriers ca ON ca.id = s.carrier_id
    LEFT JOIN users u ON u.id = s.user_id
    LEFT JOIN users su ON su.id = s.shipper_user_id
    WHERE s.id = ?`, [req.params.id]);
  if (!sale) return res.status(404).json({ error: 'Không tìm thấy hoá đơn' });
  sale.items = all(`
    SELECT si.*, p.base_unit
    FROM sale_items si LEFT JOIN products p ON p.id = si.product_id
    WHERE si.sale_id = ? ORDER BY si.id`, [sale.id]);
  /* Số tiền người giao phải thu của khách = phần thu hộ còn lại. Đơn ghi nợ
     hoặc đã trả đủ tại quầy thì người giao không thu gì. */
  sale.cod_left = sale.cod_status === 'pending' ? sale.cod_amount - sale.cod_collected : 0;
  sale.owed = sale.cod_left;
  res.json(sale);
});

/* ========================== CÔNG NỢ KHÁCH ========================== */

r.get('/customer-debts', (req, res) => {
  const rows = all('SELECT * FROM customers WHERE active = 1 ORDER BY name');
  const out = [];
  for (const c of rows) {
    const debt = customerDebt(c.id);
    if (debt === 0 && req.query.all !== '1') continue;
    /* Hoá đơn còn nợ tính theo TỪNG hoá đơn (đã trừ tiền thu gán vào nó),
       không phải "total > paid" — hoá đơn khách trả nợ rồi mà vẫn đếm là
       còn nợ thì tuổi nợ cứ tăng mãi, khách bị chặn mua nợ oan. */
    const open = (debtBreakdown(c.id)?.invoices || []).filter((i) => i.remaining > 0);
    out.push({
      id: c.id, code: c.code, name: c.name, phone: c.phone,
      opening_debt: c.opening_debt, debt_limit: c.debt_limit, debt,
      over_limit: c.debt_limit > 0 && debt > c.debt_limit,
      unpaid_bills: open.length,
      oldest_unpaid: open[0]?.ts || null,
      // Nợ lâu nhất bao nhiêu ngày — để màn hình bán hàng tô đỏ khoản nợ dai
      oldest_days: open[0]?.age_days || 0,
    });
  }
  res.json(out);
});

export default r;
