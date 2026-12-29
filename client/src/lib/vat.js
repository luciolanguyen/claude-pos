/* ====================================================================
   THUẾ SUẤT GTGT KHI NHẬP HÀNG (chủ tiệm báo 29/12/2026)

   Hàng đang khai 8% là hàng được giảm thuế. Từ 01/01/2027 hết giảm, phiếu
   nhập tính 10%. Đổi theo NGÀY LẬP PHIẾU chứ không sửa thẻ hàng hoá: thuế
   suất ở thẻ hàng còn dùng cho hoá đơn bán, và phiếu nhập trong năm 2026
   vẫn phải ra 8%. Hàng khai 0, 5, 10% giữ nguyên.
   File thuần, không import gì.
   ==================================================================== */

export const VAT_10_FROM = '2027-01-01';

/**
 * Thuế suất áp cho phiếu nhập.
 * @param rate thuế suất khai ở thẻ hàng hoá
 * @param day  ngày lập phiếu, YYYY-MM-DD
 */
export function purchaseVat(rate, day) {
  const x = Number(rate) || 0;
  return x === 8 && day >= VAT_10_FROM ? 10 : x;
}

/** Nhãn mức thuế của cả phiếu: "VAT 10%", hoặc "VAT 5% / 10%" khi phiếu lẫn nhiều mức. */
export function vatLabel(rates) {
  const list = [...new Set(rates)].sort((a, b) => a - b);
  return `VAT ${list.map((x) => `${x}%`).join(' / ')}`;
}
