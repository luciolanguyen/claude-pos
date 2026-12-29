/**
 * ĐỢT 17 — thuế suất nhập hàng 10% từ 01/01/2027.
 */
import { section, ok } from '../lib.mjs';
import { purchaseVat, vatLabel } from '../../client/src/lib/vat.js';
import { purchaseMath } from '../../client/src/lib/purchaseMath.js';

export default async function run() {
  section('ĐỢT 17 — thuế suất nhập hàng 2027');
  ok('ngày cuối 2026 vẫn 8%', purchaseVat(8, '2026-12-31') === 8);
  ok('từ 01/01/2027 là 10%', purchaseVat(8, '2027-01-01') === 10 && purchaseVat(8, '2028-05-02') === 10);
  ok('hàng khai 0, 5, 10% giữ nguyên', [0, 5, 10].every((x) => purchaseVat(x, '2027-06-01') === x));
  const m = purchaseMath({}, [{ qty: 2, factor: 1, price: 500000, vat_rate: purchaseVat(8, '2027-01-01') }]);
  ok('nhập 1.000.000 đ thì thuế 100.000 đ', m.vatAmount === 100000 && m.total === 1100000, String(m.vatAmount));
  ok('ghi chú đúng mức thuế', vatLabel([10, 10]) === 'VAT 10%' && vatLabel([10, 5]) === 'VAT 5% / 10%');
}
