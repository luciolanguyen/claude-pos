import { createContext, useContext, useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { api, setPayrollToken } from './api';

const AppCtx = createContext(null);
export const useApp = () => useContext(AppCtx);

const LS_USER = 'thpos.user';

export function AppProvider({ children }) {
  const [settings, setSettings] = useState(null);
  const [user, setUser] = useState(() => {
    try {
      const u = JSON.parse(localStorage.getItem(LS_USER) || 'null');
      /* Máy đăng nhập từ bản cũ chỉ lưu số id, chưa có mã đăng nhập — máy chủ
         không còn nhận, cho đăng nhập lại một lần */
      if (u && !u.token) { localStorage.removeItem(LS_USER); return null; }
      return u;
    } catch { return null; }
  });
  const [meta, setMeta] = useState({ priceLists: [], warehouses: [], categories: [], accounts: [] });
  /* Quyền do máy chủ trả về, không tự suy ra ở máy khách — để giao diện và
     máy chủ luôn hiểu giống nhau về việc ai được làm gì. */
  const [access, setAccess] = useState({ can: [], permissions: {}, login_required: true });
  const [toasts, setToasts] = useState([]);
  const [loading, setLoading] = useState(true);
  const toastId = useRef(0);

  const toast = useCallback((message, kind = 'ok', ms = 3200) => {
    const id = ++toastId.current;
    setToasts((t) => [...t, { id, message, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), ms);
  }, []);

  const dismissToast = useCallback((id) => {
    setToasts((t) => t.filter((x) => x.id !== id));
  }, []);

  const loadMeta = useCallback(async () => {
    const [priceLists, warehouses, categories, accounts] = await Promise.all([
      api.priceLists(), api.warehouses(), api.categories(), api.cashAccounts(),
    ]);
    setMeta({ priceLists, warehouses, categories, accounts });
  }, []);

  const loadSettings = useCallback(async () => {
    setSettings(await api.settings());
  }, []);

  /** Trả true nếu gọi API được (đã đăng nhập, hoặc tiệm tắt đăng nhập). */
  const loadAccess = useCallback(async () => {
    let signedIn = false;
    try {
      const me = await api.me();
      /* Máy chủ cấp mã mới mỗi lần hỏi: thay vào để mã không bao giờ hết hạn
         trên máy dùng hằng ngày */
      if (me.token) {
        try {
          const u = JSON.parse(localStorage.getItem(LS_USER) || 'null');
          if (u && u.id === me.user?.id) localStorage.setItem(LS_USER, JSON.stringify({ ...u, token: me.token }));
        } catch { /* trình duyệt chặn bộ nhớ — lần sau đăng nhập lại */ }
      }
      const rest = { ...me };
      delete rest.token;
      setAccess(rest);
      signedIn = !!me.user || !me.login_required;
      /* Máy còn nhớ người đăng nhập mà máy chủ không nhận mã (hết hạn, bị thu
         hồi, sửa tay): về màn đăng nhập, đừng để trơ ra trang "không có quyền" */
      if (me.login_required && !me.user && localStorage.getItem(LS_USER)) {
        window.dispatchEvent(new CustomEvent('thpos:auth-expired'));
      }
    } catch {
      setAccess({ can: [], permissions: {}, login_required: true });
    }
    return signedIn;
  }, []);

  useEffect(() => {
    (async () => {
      try {
        /* Chưa đăng nhập thì máy chủ chỉ trả tên tiệm — danh mục nền để lúc đăng nhập xong */
        const [signedIn] = await Promise.all([loadAccess(), loadSettings()]);
        if (signedIn) await loadMeta();
      } catch (e) {
        toast('Không kết nối được máy chủ: ' + e.message, 'bad', 8000);
      } finally {
        setLoading(false);
      }
    })();
  }, [loadSettings, loadMeta, loadAccess, toast]);

  const login = useCallback(async (u) => {
    // Ghi vào localStorage trước rồi mới hỏi quyền, vì lớp gọi API đọc mã
    // đăng nhập từ đó để gửi kèm mỗi lời gọi.
    localStorage.setItem(LS_USER, JSON.stringify(u));
    // Nạp đủ kho, bảng giá, quỹ rồi mới mở màn hình — mở trước thì màn hình bán
    // hàng lấy kho mặc định rỗng.
    try {
      await Promise.all([loadAccess(), loadSettings(), loadMeta()]);
    } catch (e) {
      toast('Không tải được danh mục: ' + e.message, 'bad', 8000);
    }
    setUser(u);
  }, [loadAccess, loadSettings, loadMeta, toast]);

  const logout = useCallback(() => {
    setUser(null);
    localStorage.removeItem(LS_USER);
    setPayrollToken('');
    setAccess({ can: [], permissions: {}, login_required: true });
  }, []);

  /* Mã đăng nhập bị máy chủ từ chối (hết hạn, đổi mật khẩu, đổi vai trò, bị
     khoá): về màn đăng nhập ngay */
  useEffect(() => {
    const onExpired = () => {
      if (!localStorage.getItem(LS_USER)) return;
      logout();
      toast('Phiên đăng nhập đã hết hoặc tài khoản vừa được đổi. Hãy đăng nhập lại.', 'bad', 6000);
    };
    window.addEventListener('thpos:auth-expired', onExpired);
    return () => window.removeEventListener('thpos:auth-expired', onExpired);
  }, [logout, toast]);

  /* Cỡ chữ in K80 (16/11/2026): gắn lên thẻ <html> để mọi mẫu K80 — hoá đơn,
     phiếu soạn hàng, phiếu thu, phiếu bảo hành… — cùng to lên một lượt.
     Xem .print-k80 trong index.css. */
  useEffect(() => {
    const inv = settings?.invoice || {};
    const root = document.documentElement;
    const font = ['medium', 'large'].includes(inv.k80_font) ? inv.k80_font : 'small';
    if (font === 'small') root.removeAttribute('data-k80-font');
    else root.setAttribute('data-k80-font', font);
    root.style.setProperty('--k80-w', `${Number(inv.k80_width) || 72}mm`);
  }, [settings]);

  const saveSettings = useCallback(async (patch) => {
    const next = await api.put('/settings', patch);
    setSettings(next);
    return next;
  }, []);

  /* can('cash.manage') — dùng để ẩn menu và khoá nút. Chặn thật nằm ở máy chủ. */
  const canSet = useMemo(() => new Set(access.can || []), [access.can]);
  const can = useCallback((perm) => canSet.has(perm), [canSet]);

  const store = settings?.store || {};

  /* Tiêu đề tab theo tên cửa hàng đã khai ở Thiết lập (việc 1, 10/10). Chưa khai thì giữ chữ trung tính. */
  useEffect(() => {
    const name = String(store.name || '').trim();
    document.title = name ? `${name} · Bán hàng` : 'Phần mềm bán hàng';
  }, [store.name]);
  const defaultWarehouse = meta.warehouses.find((w) => w.is_default)?.id || meta.warehouses[0]?.id;
  const defaultPriceList = meta.priceLists.find((p) => p.is_default)?.id || meta.priceLists[0]?.id;

  return (
    <AppCtx.Provider value={{
      settings, store, saveSettings, loadSettings,
      user, login, logout, can, access, loadAccess,
      meta, loadMeta, defaultWarehouse, defaultPriceList,
      toast, toasts, dismissToast, loading,
    }}>
      {children}
    </AppCtx.Provider>
  );
}

/* ------------------------------------------------------------------ */
/* Hook tải dữ liệu: tự huỷ kết quả cũ nếu tham số đổi giữa chừng.     */
/* ------------------------------------------------------------------ */
export function useFetch(fn, deps = [], { skip = false } = {}) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(!skip);
  const [tick, setTick] = useState(0);
  const fnRef = useRef(fn);
  fnRef.current = fn;

  useEffect(() => {
    if (skip) { setBusy(false); return; }
    let alive = true;
    setBusy(true);
    setError(null);
    Promise.resolve(fnRef.current())
      .then((d) => { if (alive) { setData(d); setError(null); } })
      .catch((e) => { if (alive) setError(e); })
      .finally(() => { if (alive) setBusy(false); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick, skip]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data, error, busy, reload, setData };
}

/** Trì hoãn giá trị — dùng cho ô tìm kiếm để không gọi API mỗi lần gõ. */
export function useDebounced(value, ms = 300) {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/** Lưu trạng thái nhỏ vào localStorage (giỏ hàng đang dở, bộ lọc...). */
export function useLocal(key, initial) {
  const [v, setV] = useState(() => {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : initial;
    } catch { return initial; }
  });
  useEffect(() => {
    try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* hết dung lượng */ }
  }, [key, v]);
  return [v, setV];
}

/**
 * Kiểu tìm kiếm dùng chung cho MỌI ô tìm trong phần mềm (tài liệu 13, mục 2.1).
 *
 * Nhớ một chỗ duy nhất: người quen gõ một khúc tên thì mọi màn hình đều tìm
 * kiểu "có chứa"; người hay quét mã vạch bật "chính xác" một lần là cả phần
 * mềm theo. Đổi ở màn hình nào thì các màn hình khác cũng theo lần sau mở.
 */
export function useSearchMode() {
  const [mode, setMode] = useLocal('thpos.search_mode', 'contains');
  return [mode === 'exact' ? 'exact' : 'contains', setMode];
}

/* ------------------------------------------------------------------ */
/* Hook cho danh sách có phân trang phía máy chủ                       */
/*                                                                     */
/* Máy chủ trả { rows, total }. Cỡ trang nhớ theo từng màn hình trong  */
/* localStorage, để thu ngân quen xem 50 dòng thì lần sau mở ra vẫn 50 */
/* mà không ảnh hưởng màn hình khác.                                   */
/* ------------------------------------------------------------------ */

export const PAGE_SIZES = [10, 20, 50, 100];

export function usePaged(fn, deps = [], { key = null, defaultSize = 20 } = {}) {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSizeRaw] = useState(() => {
    if (!key) return defaultSize;
    const v = Number(localStorage.getItem(`thpos.pagesize.${key}`));
    return PAGE_SIZES.includes(v) ? v : defaultSize;
  });

  const setPageSize = useCallback((v) => {
    setPageSizeRaw(v);
    setPage(1);                       // đổi cỡ trang thì về trang đầu
    if (key) {
      try { localStorage.setItem(`thpos.pagesize.${key}`, String(v)); } catch { /* trình duyệt chặn */ }
    }
  }, [key]);

  // Đổi bộ lọc thì quay về trang 1, nếu không sẽ rơi vào trang trống
  const depKey = JSON.stringify(deps);
  useEffect(() => { setPage(1); }, [depKey]);

  const res = useFetch(() => fn({ page, page_size: pageSize }), [depKey, page, pageSize]);
  const data = res.data;

  return {
    ...res,
    rows: Array.isArray(data) ? data : (data?.rows || []),
    total: Array.isArray(data) ? data.length : (data?.total || 0),
    extra: Array.isArray(data) ? {} : (data || {}),
    page, setPage, pageSize, setPageSize,
  };
}

/**
 * Kéo hết mọi trang của một danh sách có phân trang.
 * Dùng cho việc xuất Excel: người dùng lọc ra 700 hoá đơn thì file phải có
 * đủ 700 dòng, chứ không phải 20 dòng của trang đang mở.
 */
export async function fetchAllPages(fn, { pageSize = 200, maxPages = 200 } = {}) {
  const out = [];
  for (let page = 1; page <= maxPages; page++) {
    const res = await fn({ page, page_size: pageSize });
    const rows = Array.isArray(res) ? res : (res?.rows || []);
    out.push(...rows);
    const total = Array.isArray(res) ? rows.length : (res?.total ?? out.length);
    if (out.length >= total || rows.length === 0) break;
  }
  return out;
}
