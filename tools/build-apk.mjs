/**
 * Dựng file APK cài điện thoại Android — không cần Android Studio / Gradle.
 *
 *   node tools/build-apk.mjs
 *
 * Cần: Java (JDK 17+) và Android SDK có platforms;android-34 + build-tools;35.0.0
 * (mặc định %LOCALAPPDATA%\Android\Sdk, hoặc đặt ANDROID_HOME / JAVA_HOME).
 *
 * Ra: data/android/thanh-hoa-pos.apk. Máy chủ phát file này ở
 * /thanh-hoa-pos.apk để điện thoại tải về cài (xem server/phone.js).
 *
 * KHOÁ KÝ APP nằm ở data/android/ (không lên git — repo công khai). Mất khoá
 * này thì bản sau không cài đè được lên bản cũ, phải gỡ app ra cài lại (mất
 * giỏ đang dở trên điện thoại). Sao lưu cả thư mục data/android.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP = path.join(ROOT, 'android');
const OUT_DIR = path.join(ROOT, 'data', 'android');
const BUILD = path.join(OUT_DIR, 'build');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
/* Mã phiên bản tăng theo thời gian dựng: bản sau luôn cài đè được bản trước */
const VERSION_CODE = Math.floor(Date.now() / 60000) - 29_000_000;

const win = process.platform === 'win32';
const SDK = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT
  || path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk');
const BT = path.join(SDK, 'build-tools', '35.0.0');
const ANDROID_JAR = path.join(SDK, 'platforms', 'android-34', 'android.jar');
const JAVA_HOME = process.env.JAVA_HOME
  || ['C:/Program Files/Android/openjdk/jdk-21.0.8', 'C:/Program Files/Android/Android Studio/jbr']
    .find((p) => fs.existsSync(path.join(p, 'bin')));
const jbin = (n) => (JAVA_HOME ? path.join(JAVA_HOME, 'bin', n + (win ? '.exe' : '')) : n);
const bt = (n, bat = false) => path.join(BT, n + (win ? (bat ? '.bat' : '.exe') : ''));

for (const [what, p] of [['build-tools 35.0.0', BT], ['android-34', ANDROID_JAR]]) {
  if (!fs.existsSync(p)) {
    console.error(`Thiếu ${what} (${p}). Cài: sdkmanager "platforms;android-34" "build-tools;35.0.0"`);
    process.exit(1);
  }
}

const env = { ...process.env, ...(JAVA_HOME ? { JAVA_HOME, PATH: path.join(JAVA_HOME, 'bin') + path.delimiter + process.env.PATH } : {}) };
const run = (cmd, args) => {
  /* .bat trên Windows phải chạy qua cmd */
  const viaCmd = win && cmd.endsWith('.bat');
  execFileSync(viaCmd ? 'cmd.exe' : cmd, viaCmd ? ['/c', cmd, ...args] : args, { stdio: 'inherit', env });
};

fs.rmSync(BUILD, { recursive: true, force: true });
for (const d of ['gen', 'classes', 'dex']) fs.mkdirSync(path.join(BUILD, d), { recursive: true });

/* 1. Tài nguyên: biên dịch rồi nối với manifest thành bộ khung APK */
console.log('1/5 Tài nguyên…');
run(bt('aapt2'), ['compile', '--dir', path.join(APP, 'res'), '-o', path.join(BUILD, 'res.zip')]);
run(bt('aapt2'), ['link', '-I', ANDROID_JAR, '--manifest', path.join(APP, 'AndroidManifest.xml'),
  '-A', path.join(APP, 'assets'), '--java', path.join(BUILD, 'gen'),
  '--min-sdk-version', '24', '--target-sdk-version', '34',
  '--version-code', String(VERSION_CODE), '--version-name', VERSION,
  '-o', path.join(BUILD, 'base.apk'), path.join(BUILD, 'res.zip')]);

/* 2. Mã Java (+ BuildInfo mang số phiên bản). Cần build-tools 35 trở lên: d8
   bản 34 vấp NullPointerException ở lớp lồng (inner class) do javac 21 biên
   dịch — javac mới ghi tên tham số ẩn this$0 là rỗng. */
console.log('2/5 Biên dịch Java…');
const infoDir = path.join(BUILD, 'gen', 'vn', 'thanhhoa', 'pos');
fs.mkdirSync(infoDir, { recursive: true });
fs.writeFileSync(path.join(infoDir, 'BuildInfo.java'),
  `package vn.thanhhoa.pos;\nfinal class BuildInfo { static final String VERSION = "${VERSION} (${VERSION_CODE})"; }\n`);
const sources = [];
const walk = (d) => {
  for (const f of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, f.name);
    if (f.isDirectory()) walk(p); else if (p.endsWith('.java')) sources.push(p);
  }
};
walk(path.join(APP, 'src'));
walk(path.join(BUILD, 'gen'));
run(jbin('javac'), ['-encoding', 'UTF-8', '-source', '8', '-target', '8', '-nowarn', '-Xlint:-options',
  '-classpath', ANDROID_JAR, '-d', path.join(BUILD, 'classes'), ...sources]);

/* 3. Đổi .class sang .dex */
console.log('3/5 Đổi sang dex…');
const classFiles = [];
const walkC = (d) => {
  for (const f of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, f.name);
    if (f.isDirectory()) walkC(p); else if (p.endsWith('.class')) classFiles.push(p);
  }
};
walkC(path.join(BUILD, 'classes'));
run(bt('d8', true), ['--release', '--min-api', '24', '--lib', ANDROID_JAR,
  '--output', path.join(BUILD, 'dex'), ...classFiles]);

/* 4. Gắn classes.dex vào APK rồi căn lề */
console.log('4/5 Đóng gói…');
fs.copyFileSync(path.join(BUILD, 'base.apk'), path.join(BUILD, 'unsigned.apk'));
execFileSync(jbin('jar'), ['ufM', path.join(BUILD, 'unsigned.apk'), '-C', path.join(BUILD, 'dex'), 'classes.dex'],
  { stdio: 'inherit', env });
run(bt('zipalign'), ['-p', '-f', '4', path.join(BUILD, 'unsigned.apk'), path.join(BUILD, 'aligned.apk')]);

/* 5. Ký. Khoá tạo một lần, giữ mãi — xem chú thích đầu file */
console.log('5/5 Ký app…');
const KS = path.join(OUT_DIR, 'thanh-hoa-pos.keystore');
const PASS_FILE = path.join(OUT_DIR, 'keystore-pass.txt');
if (!fs.existsSync(KS)) {
  const pass = crypto.randomBytes(18).toString('base64url');
  fs.writeFileSync(PASS_FILE, pass);
  execFileSync(jbin('keytool'), ['-genkeypair', '-keystore', KS, '-storetype', 'PKCS12',
    '-storepass', pass, '-keypass', pass, '-alias', 'thpos', '-keyalg', 'RSA', '-keysize', '2048',
    '-validity', '10000', '-dname', 'CN=Thanh Hoa POS, O=Tiem dien Thanh Hoa, C=VN'], { stdio: 'inherit', env });
  console.log(`   Đã tạo khoá ký mới: ${KS} — SAO LƯU file này cùng ${PASS_FILE}.`);
}
const pass = fs.readFileSync(PASS_FILE, 'utf8').trim();
const APK = path.join(OUT_DIR, 'thanh-hoa-pos.apk');
run(bt('apksigner', true), ['sign', '--ks', KS, '--ks-key-alias', 'thpos',
  '--ks-pass', `pass:${pass}`, '--key-pass', `pass:${pass}`,
  '--out', APK, path.join(BUILD, 'aligned.apk')]);
run(bt('apksigner', true), ['verify', APK]);
fs.rmSync(APK + '.idsig', { force: true });

const size = (fs.statSync(APK).size / 1024).toFixed(0);
console.log(`\nXong: ${APK} (${size} KB) — phiên bản ${VERSION} (${VERSION_CODE})`);
