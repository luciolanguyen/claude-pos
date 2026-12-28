/* ====================================================================
   BẢNG CHẶN QUYỀN THEO ĐƯỜNG DẪN API

   Gom hết vào một chỗ để soát cho dễ: nhìn bảng này là biết ai vào được
   cái gì, khỏi phải lục từng file route.

   Luật đọc từ trên xuống, gặp cái khớp đầu tiên là dừng — nên đường dẫn
   hẹp phải đặt trước đường dẫn rộng. Quyền ghi `null` nghĩa là ai đăng
   nhập cũng gọi được; đường dẫn không có trong bảng cũng vậy.
   ==================================================================== */

/**
 * Mở cho cả người CHƯA đăng nhập: đúng những gì màn hình đăng nhập cần. /users và
 * /settings trả bản rút gọn khi chưa đăng nhập (routes/system.js); ảnh hàng hoá thì
 * thẻ <img> không gửi được mã đăng nhập.
 */
const PUBLIC = [
  ['POST', /^\/login$/],
  ['GET',  /^\/users$/],
  ['GET',  /^\/settings$/],
  ['GET',  /^\/product-image\//],
];
export const isPublic = (method, urlPath) => {
  const p = urlPath.replace(/\/+$/, '') || '/';
  return PUBLIC.some(([m, re]) => m === method && re.test(p));
};

/** [phương thức, biểu thức đường dẫn, quyền cần có hoặc null] */
export const ACCESS_RULES = [
  /* --- Danh mục nền: máy khách nạp lúc mở phần mềm, ai cũng cần --- */
  ['GET',  /^\/price-lists/,              null],
  ['GET',  /^\/warehouses/,               null],
  ['GET',  /^\/categories/,               null],
  ['GET',  /^\/cash\/accounts/,           null],
  ['GET',  /^\/settings/,                 null],
  /* Số chứng từ, đường dẫn file dữ liệu: chỉ người quản thiết lập */
  ['GET',  /^\/system-info/,              'settings.manage'],
  ['GET',  /^\/carriers/,                 null],
  ['GET',  /^\/users$/,                   null],   // màn hình đăng nhập cần
  /* Ảnh hàng hoá và danh sách hàng ghim đầu lưới: màn hình bán hàng cần,
     mà ảnh thì không có gì bí mật (tài liệu 13, 14) */
  ['GET',  /^\/product-image\//,          null],
  ['GET',  /^\/pos-featured$/,            null],

  /* --- Bảng lương (plan 28): đặt trước mọi luật rộng. Thu ngân bấm "Trừ vào
     lương" ở quầy chỉ đọc được TÊN nhân viên để chọn — không thấy lương,
     không thấy số dư. Mọi đường khác còn phải mở bằng PIN (routes/payroll.js). --- */
  ['GET',  /^\/payroll\/employee-names$/,  'sale.pos'],
  ['*',    /^\/payroll/,                   'payroll.manage'],
  /* Chấm công ngoài quầy (yêu cầu 28/09, phần III.1): quản lý đứng bán hàng chấm
     hộ cả tiệm, nên chỉ cần quyền bán hàng. Hai đường này chỉ có TÊN và GIỜ,
     không kèm đồng lương nào — xem routes/pos-extras.js. */
  ['*',    /^\/attendance\/today$/,        'sale.pos'],

  /* --- Bán hàng: phần việc của thu ngân --- */
  ['POST', /^\/sales\/\d+\/cancel$/,      'sale.void'],
  /* Khai lại hoa hồng / giá bốc của hàng mua hộ sau khi bán (BRD nâng cấp, mục 5):
     chỉ người được xem giá vốn — tức chủ và quản lý — mới đụng tới phần lãi này */
  ['PUT',  /^\/sales\/\d+\/consign-items\/\d+$/, 'cost.view'],
  ['POST', /^\/sales$/,                   'sale.pos'],
  ['POST', /^\/sales\/\d+\/pay$/,         'sale.pos'],
  ['PUT',  /^\/sales\/\d+\/delivery$/,    'sale.pos'],
  /* Đối soát COD: người giao nộp tiền về quầy — việc của thu ngân */
  ['PUT',  /^\/sales\/\d+\/cod$/,         'sale.pos'],
  ['GET',  /^\/cod-receivables/,          'sale.view'],
  /* Gõ PIN quản lý: thu ngân gọi được, vì chính thu ngân là người cần
     duyệt. Khoá theo quyền bán hàng để biết ai đang thử, chặn gõ mò. */
  ['POST', /^\/auth\/approve$/,            'sale.pos'],
  ['GET',  /^\/pos\/policy$/,              null],
  /* Danh sách nợ quá hạn ngoài thanh POS: người đứng quầy phải thấy ai đang
     nợ trễ để đòi ngay lúc gặp mặt, nên mở theo quyền bán hàng. */
  ['GET',  /^\/pos\/overdue-debts$/,        'sale.pos'],
  ['GET',  /^\/vouchers/,                  'sale.pos'],
  ['GET',  /^\/deliveries/,                'sale.view'],
  ['GET',  /^\/sales/,                    'sale.view'],
  ['*',    /^\/drafts/,                   'sale.pos'],
  ['*',    /^\/price-history/,            'sale.pos'],
  ['*',    /^\/sale-returns/,             'sale.return'],
  ['POST', /^\/sale-exchanges$/,           'sale.return'],
  ['*',    /^\/orders/,                   'order.manage'],

  /* --- Phiếu tạm: ai lập được phiếu loại nào thì lưu tạm được loại đó.
     Một tờ nháp không đụng kho, không đụng tiền, nên để chung một quyền
     rộng là được — nhưng vẫn phải đăng nhập. --- */
  ['*',    /^\/doc-drafts/,               'product.view'],

  /* --- Phiếu báo hết hàng --- */
  /* Lập phiếu và đếm hàng là việc của nhân viên kho và thu ngân đứng quầy.
     Nhưng CÂN BẰNG KHO và TÁCH PHIẾU NHẬP thì phải người quản: một cái sửa
     thẳng tồn kho, một cái mở đường cho việc chi tiền mua hàng. */
  ['POST', /^\/requisitions\/\d+\/adjust$/, 'stock.manage'],
  ['POST', /^\/requisitions\/\d+\/split$/,  'purchase.manage'],
  /* Gộp phiếu và gán mối hàng loạt: hai việc của kế toán mua hàng */
  ['POST', /^\/requisitions\/merge$/,       'purchase.manage'],
  ['POST', /^\/requisitions\/\d+\/assign-supplier$/, 'purchase.manage'],
  /* Gợi ý mối kèm giá mối báo — là giá vốn, khoá theo quyền mua hàng */
  ['GET',  /^\/requisition-supplier-options$/, 'purchase.manage'],
  ['*',    /^\/requisition/,               'product.view'],

  /* Danh sách mối của một mặt hàng: xem thì cần biết giá nhập lần trước,
     nên khoá theo quyền mua hàng. */
  ['*',    /^\/products\/\d+\/suppliers$/, 'purchase.manage'],
  /* Ghi chú hàng đặc thù: thu ngân đứng quầy phải ĐỌC được để biết khách
     gọi món đó là gì, nhưng khai thì phải người quản danh mục khách. */
  ['GET',  /^\/customers\/\d+\/product-notes$/, 'sale.pos'],
  ['*',    /^\/product-notes/,            'customer.manage'],
  /* Sửa công nợ và chốt sổ (plan 31, 6b / 6c): đặt TRƯỚC luật /customers,
     /suppliers chung — để sau thì luật rộng nuốt mất, ai quản khách cũng sửa
     được nợ. Xem sổ và lịch sử sửa thì vẫn theo quyền khách / mua hàng. */
  /* Nhập khách / NCC từ Excel (10/10): đặt TRƯỚC luật /customers, /suppliers — đặt sau là bị ăn mất */
  ['POST', /^\/(customers|suppliers)\/import$/, 'data.import'],
  ['POST', /^\/(customers|suppliers)\/\d+\/debt-(adjustments|closings)$/, 'debt.adjust'],
  ['DELETE', /^\/(customers|suppliers)\/\d+\/debt-closings\/\d+$/, 'debt.adjust'],
  ['*',    /^\/debt-closings/,             'debt.adjust'],
  ['GET',  /^\/suppliers\/\d+\/debt-/,       'purchase.manage'],
  ['*',    /^\/customer-debts/,           'customer.manage'],
  ['*',    /^\/customers/,                'customer.manage'],
  /* Dòng thời gian bảo hành / sửa chữa của một hoá đơn: thu ngân mở hoá
     đơn thấy dấu "đã từng bảo hành" thì phải bấm xem được (tài liệu 09) */
  /* Bảo hành & sửa chữa (vai trò Thợ, 25/10/2026). Đọc phiếu thì ai nhận máy
     cũng đọc được — routes/warranty.js cắt tiền theo quyền người xem. */
  ['PUT',  /^\/warranty\/\d+\/proposal$/,  'warranty.work'],
  ['POST', /^\/warranty\/\d+\/done$/,      'warranty.work'],
  ['POST', /^\/warranty\/\d+\/status$/,    'warranty.work'],
  ['POST', /^\/warranty\/\d+\/approval$/,  'warranty.deliver'],
  ['POST', /^\/warranty\/\d+\/deliver$/,   'warranty.deliver'],
  ['POST', /^\/warranty\/\d+\/photos$/,    'warranty.receive'],
  ['PUT',  /^\/warranty\/\d+$/,            'warranty.receive'],
  ['POST', /^\/warranty$/,                 'warranty.receive'],
  ['GET',  /^\/warranty-history$/,         'warranty.receive'],
  ['GET',  /^\/warranty/,                  'warranty.receive'],
  /* Còn lại: giỏ linh kiện có giá, tiền công, phí, báo giá, đổi máy, huỷ, xoá ảnh */
  ['*',    /^\/warranty/,                  'warranty.quote'],

  /* --- Hàng hoá: xem được, sửa thì không --- */
  /* Nhập danh mục hàng loạt từ file: đặt TRƯỚC mọi luật /products, vì
     access-map đọc từ trên xuống và dừng ở luật khớp đầu tiên — để sau
     thì luật rộng nuốt mất, quyền mới không có tác dụng mà không ai biết.
     Một file nhập sai là hỏng cả danh mục, nặng hơn hẳn sửa một mặt hàng. */
  ['POST', /^\/products\/import$/,        'data.import'],
  /* Mã vạch (plan 30, §10): tra mã theo quyền xem hàng; đổi tiền tố / số chữ số
     và xử lý mã trùng đụng tới cả danh mục nên cần quyền thiết lập */
  ['GET',  /^\/barcodes\/lookup$/,         'product.view'],
  ['GET',  /^\/barcode-settings$/,          'product.manage'],
  ['PUT',  /^\/barcode-settings$/,          'settings.manage'],
  ['POST', /^\/barcode-conflicts\/resolve$/, 'settings.manage'],
  ['GET',  /^\/products\/import-meta$/,   'data.import'],

  /* Lịch sử nhập hàng hiện giá nhập của từng mối — đó là giá vốn, phải
     khoá riêng chứ không cho lọt qua quyền xem hàng hoá thông thường. */
  ['GET',  /^\/products\/\d+\/purchase-history$/, 'cost.view'],
  /* Ma trận giá nhập của mọi mối cho một mặt hàng: là giá vốn, nhưng người
     lập phiếu nhập bắt buộc phải thấy để ép giá — khoá theo quyền mua hàng.
     Phải đứng TRƯỚC luật GET /products rộng bên dưới: trước 24/10/2026 nó nằm
     ở mục mua hàng, bị luật rộng che mất nên thu ngân cũng đọc được. */
  ['GET',  /^\/products\/\d+\/supplier-prices$/, 'purchase.manage'],
  ['GET',  /^\/products/,                 'product.view'],
  ['PUT',  /^\/products\/\d+\/cost$/,     'cost.view'],
  ['*',    /^\/products/,                 'product.manage'],
  /* Hàng ghim đầu lưới POS: chủ tiệm quyết bán mùa nào món nào */
  ['PUT',  /^\/pos-featured$/,            'product.manage'],
  /* Bộ hàng ghim theo mùa: xem thì màn hình bán hàng cần, sửa thì phải người quản */
  ['GET',  /^\/pos-featured-sets/,         null],
  ['*',    /^\/pos-featured-sets/,         'product.manage'],
  ['*',    /^\/categories/,               'product.manage'],
  ['GET',  /^\/stock$/,                   'product.view'],
  ['*',    /^\/stock/,                    'stock.manage'],
  ['*',    /^\/productions/,              'stock.manage'],

  /* --- Mua hàng --- */
  /* Nhận hàng mù giá (24/10/2026): thủ kho lập phiếu nhận, xem phiếu nhập ở dạng
     rút gọn không tiền (routes/purchases.js lọc theo danh sách trường được phép),
     chọn mối chỉ theo tên. Mọi đường khác của mua hàng vẫn purchase.manage. */
  ['POST', /^\/purchases\/receive$/,       'purchase.receive'],
  ['GET',  /^\/purchases(\/\d+)?$/,        'purchase.receive'],
  ['GET',  /^\/supplier-names$/,           'purchase.receive'],
  ['*',    /^\/purchases/,                'purchase.manage'],
  ['*',    /^\/purchase-returns/,         'purchase.manage'],
  ['*',    /^\/suppliers/,                'purchase.manage'],
  ['GET',  /^\/suppliers\/\d+\/bought-products$/, 'purchase.manage'],

  /* --- Hàng mua hộ của chủ vãng lai (tài liệu 24, phần 5) --- */
  /* Trả gộp nợ nhiều đợt cho một chủ hàng là chi tiền thật — quyền sổ quỹ,
     không phải quyền sửa hồ sơ đối tác (yêu cầu 28/09, mục II.4). */
  ['*',    /^\/consign-partners\/\d+\/pay$/, 'cash.manage'],
  /* Thu ngân ngoài quầy cần đọc danh sách chủ hàng để chọn lúc bán. */
  ['GET',  /^\/consign-partners/,          'sale.pos'],
  ['*',    /^\/consign-partners/,          'customer.manage'],
  /* Đối soát là việc của kế toán: chốt sổ và chi tiền mặt cho chủ hàng. */
  ['*',    /^\/consign-settlements/,       'cash.manage'],
  ['GET',  /^\/consign-items$/,            'cash.manage'],
  ['GET',  /^\/consign-summary$/,          'cash.manage'],
  /* Phiếu đối chiếu công nợ lộ hoa hồng và số nợ chủ hàng — việc của sổ quỹ */
  ['GET',  /^\/consign-statement$/,        'cash.manage'],
  /* Gợi ý món mua hộ dùng ngay tại quầy lúc thêm món */
  ['GET',  /^\/consign-suggest$/,          'sale.pos'],
  ['*',    /^\/supplier-debts/,           'purchase.manage'],

  /* --- Tiền và số liệu --- */
  /* Xem lại MỘT phiếu theo số thì thu ngân cũng được, để in đưa khách.
     Còn danh sách sổ quỹ vẫn phải là người quản tiền. */
  ['GET',  /^\/cash\/transactions\/\d+$/, 'cash.voucher'],
  ['*',    /^\/cash/,                     'cash.manage'],
  ['*',    /^\/reports/,                  'report.view'],
  ['GET',  /^\/dashboard/,                'report.view'],
  ['GET',  /^\/activity/,                 'settings.manage'],

  /* --- Điểm tích luỹ (yêu cầu 28/09, mục IV.1) ---
     Sổ điểm của khách nằm dưới /customers nên ăn theo luật khách hàng ở trên.
     Còn cộng trừ điểm bằng tay là việc của chủ tiệm / quản lý. */
  ['GET',  /^\/loyalty\/config$/,          'sale.pos'],
  ['*',    /^\/loyalty/,                   'settings.manage'],

  /* --- Thiết lập --- */
  ['PUT',  /^\/settings/,                 'settings.manage'],
  ['*',    /^\/users/,                    'settings.manage'],
  ['*',    /^\/price-lists/,              'settings.manage'],
  ['*',    /^\/warehouses/,               'settings.manage'],
  ['*',    /^\/carriers/,                 'settings.manage'],
  ['*',    /^\/backup/,                   'settings.manage'],
  ['POST', /^\/restore/,                  'settings.manage'],
  ['POST', /^\/clear-transactions/,       'settings.manage'],
  ['POST', /^\/reset-all/,                'settings.manage'],

  /* Đăng nhập phải mở, vì lúc đó chưa có ai để kiểm quyền */
  ['POST', /^\/login$/,                   null],
];

/**
 * Route GHI mà quên khai trong bảng trên thì đòi quyền cao nhất.
 *
 * Trước đây quên khai là mặc định MỞ — và đúng là đã lọt: /reset-all cho
 * xoá sạch cơ sở dữ liệu, /sale-exchanges cho đổi trả hàng, ai gọi cũng
 * được. Giờ quên khai thì bị khoá chặt, người viết route mới sẽ thấy ngay
 * và phải khai tử tế. Thà chặn nhầm còn hơn mở nhầm.
 */
export const DEFAULT_WRITE_PERM = 'settings.manage';

/** Quyền cần có cho một lời gọi, hoặc null nếu ai đăng nhập cũng gọi được. */
export function permFor(method, urlPath) {
  const p = urlPath.split('?')[0].replace(/\/+$/, '') || '/';
  for (const [m, re, perm] of ACCESS_RULES) {
    if ((m === '*' || m === method) && re.test(p)) return perm;
  }
  // Đọc thì cho qua; ghi mà quên khai thì khoá lại
  return method === 'GET' ? null : DEFAULT_WRITE_PERM;
}
