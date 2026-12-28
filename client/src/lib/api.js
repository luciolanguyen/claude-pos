/** Lớp gọi API. Khi build chạy thật, server phục vụ luôn giao diện nên dùng đường dẫn tương đối. */
const BASE = '/api';

/* Máy chủ nhận ra ai đang gọi bằng mã đăng nhập có chữ ký nó cấp lúc đăng
   nhập (server/auth-token.js) — không còn tin số id trình duyệt tự khai. Đọc
   thẳng từ localStorage chứ không qua React, vì lớp gọi API này dùng được cả
   ngoài component. */
export function authToken() {
  try {
    return JSON.parse(localStorage.getItem('thpos.user') || 'null')?.token || '';
  } catch {
    return '';
  }
}

/* Phiên mở bảng lương bằng mã PIN (plan 28). Giữ trong sessionStorage: đóng
   thẻ trình duyệt là phải gõ PIN lại, và không bao giờ nằm lâu trên máy. */
const SS_PAYROLL = 'thpos.payroll';
export function payrollToken() {
  try { return sessionStorage.getItem(SS_PAYROLL) || ''; } catch { return ''; }
}
export function setPayrollToken(token) {
  try {
    if (token) sessionStorage.setItem(SS_PAYROLL, token);
    else sessionStorage.removeItem(SS_PAYROLL);
  } catch { /* trình duyệt chặn bộ nhớ phiên — lần sau hỏi PIN lại */ }
}
/** Đường dẫn ảnh phiếu ứng: thẻ <img> không gửi được header nên kèm mã đăng nhập và phiên trên địa chỉ */
export function payrollPhotoUrl(file) {
  const q = new URLSearchParams({ t: authToken(), pt: payrollToken() });
  return `${BASE}/payroll/photo/${encodeURIComponent(file)}?${q}`;
}

/* Khoá chống gửi trùng (server/idempotency.js). Mạng rớt giữa chừng thì không biết
   máy chủ đã lưu chưa: giữ khoá lại 10 phút, gửi lại ĐÚNG nội dung đó thì dùng
   khoá cũ, máy chủ trả kết quả đã lưu chứ không lập hoá đơn thứ hai. */
const unsure = new Map();            // đường dẫn + nội dung -> { key, at }
const UNSURE_MS = 10 * 60 * 1000;
/* crypto.randomUUID không có khi mở bằng http:// trong mạng nội bộ */
const newKey = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (x) => x.toString(16).padStart(2, '0')).join('');
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

async function send(method, path, init) {
  if (method !== 'POST') return fetch(BASE + path, init);
  const id = `${path}\n${init.body || ''}`;
  for (const [k, v] of unsure) if (Date.now() - v.at > UNSURE_MS) unsure.delete(k);
  const key = unsure.get(id)?.key || newKey();
  init.headers = { ...init.headers, 'X-Idempotency-Key': key };
  for (let i = 0; ; i += 1) {
    try {
      const res = await fetch(BASE + path, init);
      /* Đọc hết thân ở đây: rớt mạng giữa lúc đang nhận cũng là chưa biết kết quả */
      const text = await res.text();
      unsure.delete(id);
      return { ok: res.ok, status: res.status, text: async () => text };
    } catch {
      unsure.set(id, { key, at: Date.now() });
      if (i >= 2) {
        throw new Error('Mất kết nối tới máy chủ, chưa rõ đã lưu hay chưa. Kiểm tra mạng rồi bấm lại — bấm lại không bị lưu hai lần.');
      }
      await wait(700 * (i + 1));
    }
  }
}

async function request(method, path, body) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  const token = authToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  if (path.startsWith('/payroll')) {
    const pt = payrollToken();
    if (pt) headers['x-payroll-token'] = pt;
  }

  const res = await send(method, path, {
    method,
    headers: Object.keys(headers).length ? headers : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { error: text }; }
  /* Báo cho cả giao diện biết vừa có gì đổi trên máy chủ. Chuông đơn đặt hàng,
     danh sách đang mở... nghe sự kiện này để cập nhật ngay, khỏi đợi hết chu kỳ
     làm mới hay phải chuyển trang. */
  if (res.ok && method !== 'GET' && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('thpos:changed', { detail: { path, method } }));
  }
  /* Mã đăng nhập hết hạn hoặc bị thu hồi (đổi mật khẩu, đổi vai trò, khoá tài
     khoản): báo cho store đưa về màn đăng nhập, khỏi để người dùng bấm mãi
     mà nút nào cũng báo "Chưa đăng nhập". */
  if (res.status === 401 && data?.code === 'NO_AUTH' && token && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('thpos:auth-expired'));
  }
  if (!res.ok) {
    const err = new Error(data?.error || `Lỗi ${res.status}`);
    err.status = res.status;
    err.code = data?.code;
    /* Máy chủ báo việc này cần quản lý gõ PIN duyệt — hộp thoại dựa vào cờ
       này để mở ô nhập PIN thay vì chỉ báo lỗi */
    err.needsApproval = data?.needs_approval === true;
    /* Giữ nguyên thân lỗi: hộp nhập Excel cần bảng lỗi theo từng dòng máy chủ trả về */
    err.body = data;
    throw err;
  }
  return data;
}

/** Nối query string, bỏ qua giá trị rỗng. */
function qs(params = {}) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') p.set(k, v);
  }
  const s = p.toString();
  return s ? '?' + s : '';
}

export const api = {
  get: (p, params) => request('GET', p + qs(params)),
  post: (p, b) => request('POST', p, b),
  put: (p, b) => request('PUT', p, b),
  del: (p) => request('DELETE', p),

  /* --- Danh mục --- */
  products: (params) => request('GET', '/products' + qs(params)),
  posProducts: (params) => request('GET', '/products/pos' + qs(params)),
  product: (id) => request('GET', `/products/${id}`),
  productMoves: (id) => request('GET', `/products/${id}/moves`),
  productPurchaseHistory: (id) => request('GET', `/products/${id}/purchase-history`),
  categories: () => request('GET', '/categories'),
  priceLists: () => request('GET', '/price-lists'),
  warehouses: () => request('GET', '/warehouses'),

  /* --- Đối tác --- */
  suppliers: (params) => request('GET', '/suppliers' + qs(params)),
  supplier: (id) => request('GET', `/suppliers/${id}`),
  customers: (params) => request('GET', '/customers' + qs(params)),
  customer: (id) => request('GET', `/customers/${id}`),

  /* --- Mua hàng --- */
  purchases: (params) => request('GET', '/purchases' + qs(params)),
  purchase: (id) => request('GET', `/purchases/${id}`),
  purchaseReturns: (params) => request('GET', '/purchase-returns' + qs(params)),
  supplierDebts: (params) => request('GET', '/supplier-debts' + qs(params)),

  /* --- Bán hàng --- */
  sales: (params) => request('GET', '/sales' + qs(params)),
  sale: (id) => request('GET', `/sales/${id}`),
  saleReturns: (params) => request('GET', '/sale-returns' + qs(params)),
  customerDebts: (params) => request('GET', '/customer-debts' + qs(params)),

  /* --- Kho --- */
  stock: (params) => request('GET', '/stock' + qs(params)),
  stockMoves: (params) => request('GET', '/stock-moves' + qs(params)),
  stockTakes: () => request('GET', '/stock-takes'),
  stockTake: (id) => request('GET', `/stock-takes/${id}`),
  stockTransfers: () => request('GET', '/stock-transfers'),

  /* --- Quỹ --- */
  cashAccounts: () => request('GET', '/cash/accounts'),
  cashTransactions: (params) => request('GET', '/cash/transactions' + qs(params)),
  cashSummary: (params) => request('GET', '/cash/summary' + qs(params)),
  cashCategories: (params) => request('GET', '/cash/categories' + qs(params)),
  /* Sổ quỹ (soát quỹ 30/09): huỵ phiếu thay cho xoá, sửa phiếu, khai loại thu chi */
  cancelCashTx: (id, reason) => request('POST', `/cash/transactions/${id}/cancel`, { reason }),
  updateCashTx: (id, body) => request('PUT', `/cash/transactions/${id}`, body),
  createCashCategory: (body) => request('POST', '/cash/categories', body),
  updateCashCategory: (id, body) => request('PUT', `/cash/categories/${id}`, body),
  deleteCashCategory: (id) => request('DELETE', `/cash/categories/${id}`),

  /* --- Báo cáo --- */
  dashboard: (params) => request('GET', '/dashboard' + qs(params)),
  /* Khối "Cần xử lý" — API riêng, lỗi thì chỉ khối đó báo lỗi */
  dashboardActions: () => request('GET', '/dashboard/actions'),
  reportSales: (params) => request('GET', '/reports/sales' + qs(params)),
  reportProducts: (params) => request('GET', '/reports/products' + qs(params)),
  reportPurchases: (params) => request('GET', '/reports/purchases' + qs(params)),
  reportInventory: (params) => request('GET', '/reports/inventory' + qs(params)),
  reportPnl: (params) => request('GET', '/reports/pnl' + qs(params)),

  /* --- Sản xuất --- */
  productions: (params) => request('GET', '/productions' + qs(params)),
  production: (id) => request('GET', `/productions/${id}`),
  bom: (id) => request('GET', `/products/${id}/bom`),
  carriers: () => request('GET', '/carriers'),

  /* --- Hoá đơn tạm & lịch sử giá --- */
  drafts: () => request('GET', '/drafts'),
  draft: (id) => request('GET', `/drafts/${id}`),
  customerQuick: (id) => request('GET', `/customers/${id}/quick`),

  /* --- Báo cáo lịch sử --- */
  reportPurchaseHistory: (params) => request('GET', '/reports/purchase-history' + qs(params)),
  reportSaleHistory: (params) => request('GET', '/reports/sale-history' + qs(params)),

  /* --- Bảo hành --- */
  warranty: (params) => request('GET', '/warranty' + qs(params)),
  warrantyTicket: (id) => request('GET', `/warranty/${id}`),
  warrantyBatch: (id) => request('GET', `/warranty-batches/${id}`),
  warrantyMeta: () => request('GET', '/warranty/meta'),
  warrantySummary: () => request('GET', '/warranty-summary'),
  warrantyLookup: (q) => request('GET', '/warranty-lookup' + qs({ q })),
  warrantyReport: (params) => request('GET', '/reports/warranty' + qs(params)),
  photoUsage: () => request('GET', '/warranty/photo-usage'),

  /* --- Đổi trả hàng tại quầy --- */
  saleExchange: (body) => request('POST', '/sale-exchanges', body),
  saleLookup: (params) => request('GET', '/sales' + qs(params)),

  /* --- Đặt hàng --- */
  orders: (params) => request('GET', '/orders' + qs(params)),
  /* Đánh dấu đã đặt hàng của NCC cho phần còn thiếu của đơn (BRD mục 2) */
  orderSupply: (id, body) => request('POST', `/orders/${id}/supply`, body),
  order: (id) => request('GET', `/orders/${id}`),
  ordersSummary: () => request('GET', '/orders-summary'),
  ordersShortage: () => request('GET', '/orders-shortage'),

  /* --- Chính sách bán hàng, duyệt PIN, công nợ theo hoá đơn (đợt 13) --- */
  posPolicy: () => request('GET', '/pos/policy'),
  approve: (pin, reason) => request('POST', '/auth/approve', { pin, reason }),
  creditStatus: (id) => request('GET', `/customers/${id}/credit-status`),
  customerLedger: (id) => request('GET', `/customers/${id}/ledger`),
  customerBuyers: (id) => request('GET', `/customers/${id}/buyers`),
  proxyStats: (id) => request('GET', `/customers/${id}/proxy-stats`),
  voucher: (code) => request('GET', `/vouchers/${encodeURIComponent(code)}`),

  /* Điểm tích luỹ — ví thành viên (yêu cầu 28/09, mục IV.1) */
  loyaltyConfig: () => request('GET', '/loyalty/config'),
  customerPoints: (id, params) => request('GET', `/customers/${id}/points` + qs(params)),
  adjustPoints: (body) => request('POST', '/loyalty/adjust', body),
  codReceivables: () => request('GET', '/cod-receivables'),
  reconcileCod: (id, body) => request('PUT', `/sales/${id}/cod`, body),

  /* --- Đợt 15: ảnh hàng hoá, đơn vị tính, hàng ghim, báo giá NCC --- */
  productImages: (id, images) => request('POST', `/products/${id}/images`, { images }),
  setMainImage: (id, imgId) => request('PUT', `/products/${id}/images/${imgId}/main`),
  deleteImage: (id, imgId) => request('DELETE', `/products/${id}/images/${imgId}`),
  imageUrl: (file) => (file ? `/api/product-image/${encodeURIComponent(file)}` : null),
  deleteUnit: (id, unitId) => request('DELETE', `/products/${id}/units/${unitId}`),
  restoreUnit: (id, unitId) => request('PUT', `/products/${id}/units/${unitId}/restore`),
  quickPrice: (id, body) => request('PUT', `/products/${id}/price`, body),
  posFeatured: () => request('GET', '/pos-featured'),
  savePosFeatured: (items) => request('PUT', '/pos-featured', { items }),
  supplierQuotes: (id) => request('GET', `/suppliers/${id}/quotes`),
  saveSupplierQuotes: (id, rows) => request('PUT', `/suppliers/${id}/quotes`, { rows }),
  requisitions: (params) => request('GET', '/requisitions' + qs(params)),
  requisition: (id) => request('GET', `/requisitions/${id}`),
  supplierOptions: (productId) =>
    request('GET', '/requisition-supplier-options' + qs({ product_id: productId })),
  assignRequisitionSupplier: (id, body) => request('POST', `/requisitions/${id}/assign-supplier`, body),
  mergeRequisitions: (body) => request('POST', '/requisitions/merge', body),

  /* --- Ghi chú hàng đặc thù theo khách (tài liệu 24, phần 3) --- */
  customerProductNotes: (id) => request('GET', `/customers/${id}/product-notes`),
  addCustomerProductNote: (id, body) => request('POST', `/customers/${id}/product-notes`, body),
  updateProductNote: (id, body) => request('PUT', `/product-notes/${id}`, body),
  deleteProductNote: (id) => request('DELETE', `/product-notes/${id}`),

  /* --- Hàng mua hộ vãng lai (tài liệu 24, phần 5) --- */
  consignPartners: (params) => request('GET', '/consign-partners' + qs(params)),
  addConsignPartner: (body) => request('POST', '/consign-partners', body),
  updateConsignPartner: (id, body) => request('PUT', `/consign-partners/${id}`, body),
  deleteConsignPartner: (id) => request('DELETE', `/consign-partners/${id}`),
  consignItems: (params) => request('GET', '/consign-items' + qs(params)),
  consignSummary: (params) => request('GET', '/consign-summary' + qs(params)),
  consignSettlements: (params) => request('GET', '/consign-settlements' + qs(params)),
  consignSettlement: (id) => request('GET', `/consign-settlements/${id}`),
  settleConsign: (body) => request('POST', '/consign-settlements', body),
  payConsignSettlement: (id, body) => request('POST', `/consign-settlements/${id}/pay`, body),
  /* Trả gộp nhiều đợt của cùng một chủ hàng, một phiếu chi (yêu cầu 28/09, mục II.4) */
  payConsignPartner: (id, body) => request('POST', `/consign-partners/${id}/pay`, body),
  consignStatement: (params) => request('GET', '/consign-statement' + qs(params)),
  consignSuggest: (params) => request('GET', '/consign-suggest' + qs(params)),

  /* --- Lọc hàng từng mua của một mối, ma trận giá đa NCC (tài liệu 24, 5.2) --- */
  supplierBoughtProducts: (id, params) =>
    request('GET', `/suppliers/${id}/bought-products` + qs(params)),
  productSupplierPrices: (id) => request('GET', `/products/${id}/supplier-prices`),

  /* --- Hệ thống --- */
  me: () => request('GET', '/me'),
  settings: () => request('GET', '/settings'),
  users: () => request('GET', '/users'),
  systemInfo: () => request('GET', '/system-info'),
};
