/* Bản sao lưu tự động nằm trên máy chủ: xem lần gần nhất, tải về, khôi phục. */
import { useState } from 'react';
import { DatabaseBackup, Download, RotateCcw, AlertTriangle } from 'lucide-react';
import { api, authToken } from '../lib/api';
import { useApp, useFetch } from '../lib/store';
import { datetime } from '../lib/format';
import { Button, Modal, Field, Input, ErrorBox } from './ui';

const mb = (v) => `${(v / 1024 / 1024).toLocaleString('vi-VN', { maximumFractionDigits: 1 })} MB`;

export default function BackupCard() {
  const { toast } = useApp();
  const { data, error, reload } = useFetch(() => api.get('/backups'), []);
  const [busy, setBusy] = useState(false);
  const [all, setAll] = useState(false);
  const [pick, setPick] = useState(null);
  const [text, setText] = useState('');

  const rows = data?.rows || [];
  const last = rows[0];

  const make = async () => {
    setBusy(true);
    try {
      await api.post('/backups');
      toast('Đã sao lưu', 'ok');
      reload();
    } catch (e) { toast(e.message, 'bad', 8000); } finally { setBusy(false); }
  };

  const restore = async () => {
    setBusy(true);
    try {
      const res = await api.post(`/backups/${encodeURIComponent(pick.name)}/restore`, { confirm: text });
      toast(res.message, 'ok', 8000);
      setTimeout(() => window.location.reload(), 1500);
    } catch (e) { toast(e.message, 'bad', 8000); } finally { setBusy(false); }
  };

  const close = () => { setPick(null); setText(''); };

  return (
    <div className="card p-4">
      <h2 className="font-bold text-sm mb-1">Sao lưu tự động trên máy chủ</h2>
      <p className="text-[13px] text-muted-ink mb-3">
        Mỗi ngày một bản, giữ 14 ngày gần nhất và mỗi tháng một bản trong một năm. Trước khi khôi phục hay
        xoá dữ liệu cũng tự lưu một bản. Các bản này nằm cùng máy chủ nên <b>không cứu được khi hỏng ổ cứng</b> —
        vẫn cần tải file về cất vào USB hoặc Google Drive. Ảnh chụp không nằm trong bản sao lưu.
      </p>
      {error && <ErrorBox error={error} />}
      {data?.last_error && (
        <p className="mb-3 text-[13px] text-danger font-semibold bg-red-50 border border-danger/25 rounded p-2.5">
          Lần sao lưu gần nhất bị lỗi: {data.last_error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3 mb-3">
        <Button icon={DatabaseBackup} onClick={make} loading={busy && !pick}>Sao lưu ngay</Button>
        <span className="text-[13px]">
          {last ? <>Gần nhất: <b>{datetime(last.created_at)}</b></> : data && 'Chưa có bản nào.'}
        </span>
      </div>
      {rows.length > 0 && (
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr><th>Lúc</th><th>Loại</th><th className="text-right">Dung lượng</th><th aria-label="Thao tác" /></tr>
            </thead>
            <tbody>
              {(all ? rows : rows.slice(0, 5)).map((b) => (
                <tr key={b.name}>
                  <td className="tabular whitespace-nowrap">{datetime(b.created_at)}</td>
                  <td>{b.reason}</td>
                  <td className="text-right tabular">{mb(b.size)}</td>
                  <td>
                    <div className="flex gap-1.5 justify-end">
                      <Button
                        size="sm" icon={Download}
                        onClick={() => {
                          const t = authToken();
                          window.location.href = `/api/backups/${encodeURIComponent(b.name)}${t ? `?t=${encodeURIComponent(t)}` : ''}`;
                        }}
                      >
                        Tải về
                      </Button>
                      <Button size="sm" icon={RotateCcw} onClick={() => setPick(b)}>Khôi phục</Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {rows.length > 5 && (
        <Button size="sm" className="mt-2" onClick={() => setAll((v) => !v)}>
          {all ? 'Thu gọn' : `Xem cả ${rows.length} bản`}
        </Button>
      )}

      <Modal
        open={!!pick}
        onClose={close}
        title="Khôi phục từ bản sao lưu?"
        size="sm"
        footer={<>
          <Button onClick={close}>Huỷ bỏ</Button>
          <Button variant="danger" onClick={restore} loading={busy} disabled={text !== 'KHOI-PHUC'}>Khôi phục</Button>
        </>}
      >
        <div className="space-y-3">
          <div className="flex gap-2.5 text-[13px] leading-relaxed">
            <AlertTriangle size={20} className="text-danger shrink-0 mt-0.5" aria-hidden="true" />
            <div>
              Toàn bộ dữ liệu quay về lúc <b>{pick && datetime(pick.created_at)}</b>. Mọi hoá đơn, phiếu nhập, thu chi
              lập sau đó sẽ không còn. Dữ liệu hiện tại được tự sao lưu lại trước khi ghi đè.
            </div>
          </div>
          <Field label="Gõ chính xác KHOI-PHUC để xác nhận" htmlFor="restore-confirm">
            <Input id="restore-confirm" value={text} onChange={(e) => setText(e.target.value.toUpperCase())} autoComplete="off" />
          </Field>
        </div>
      </Modal>
    </div>
  );
}
