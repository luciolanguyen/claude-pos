/* ====================================================================
   BĂM MẬT KHẨU VÀ MÃ PIN

   Lưu dạng "scrypt$muối$băm". File dữ liệu hay file sao lưu có lọt ra ngoài
   thì không đọc ngược ra mật khẩu được. Mã PIN 4 số thì vẫn dò được nếu
   người ta cầm hẳn file dữ liệu — nên file sao lưu vẫn phải cất kỹ.
   ==================================================================== */
import crypto from 'node:crypto';

const PREFIX = 'scrypt$';
const LEN = 32;

export const isHashed = (s) => /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/.test(String(s ?? ''));

export function hashSecret(plain) {
  const salt = crypto.randomBytes(16);
  return `${PREFIX}${salt.toString('hex')}$${crypto.scryptSync(String(plain), salt, LEN).toString('hex')}`;
}

/** So mật khẩu gõ vào với bản đã băm. Bản lưu chưa băm thì coi như sai. */
export function verifySecret(plain, stored) {
  if (plain === undefined || plain === null || !isHashed(stored)) return false;
  const [, salt, want] = String(stored).split('$');
  const got = crypto.scryptSync(String(plain), Buffer.from(salt, 'hex'), LEN);
  return crypto.timingSafeEqual(got, Buffer.from(want, 'hex'));
}
