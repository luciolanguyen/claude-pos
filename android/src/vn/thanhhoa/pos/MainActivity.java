/* ====================================================================
   THẠNH HOÀ POS — APP ANDROID

   Điện thoại là một MÁY BÁN HÀNG ĐỘC LẬP (chủ tiệm chốt 16/09/2026): app
   mở đúng giao diện bán hàng của máy chủ trong tiệm qua mạng LAN, giỏ hàng
   nằm trên chính điện thoại. App chỉ là cái vỏ — mọi nghiệp vụ, phân quyền,
   đăng nhập vẫn do máy chủ lo, nên nâng cấp phần mềm KHÔNG phải cài lại app.

   Chứng chỉ HTTPS của tiệm: lần đầu gõ địa chỉ máy chủ, app hỏi qua http
   lấy chứng chỉ gốc (CA) của tiệm, đối vân tay với /api/tls-info rồi LƯU
   LẠI. Từ đó app chỉ tin những chứng chỉ máy chủ do đúng CA đó ký, đúng địa
   chỉ đó — không tin bừa mọi chứng chỉ lạ. Điện thoại khỏi phải cài chứng
   chỉ bằng tay trong Cài đặt như khi dùng Chrome.

   Thêm cho điện thoại:
     - camera quét mã vạch (xin quyền CAMERA rồi cấp cho trang)
     - window.print() → hộp in của Android (cần dịch vụ in cho máy in nhiệt)
     - chọn ảnh / chụp ảnh cho ô tải ảnh
     - nút Quay lại ở gốc: Thoát / Đổi máy chủ
     - giữ màn hình sáng lúc bán hàng
   ==================================================================== */
package vn.thanhhoa.pos;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.ContentValues;
import android.net.Uri;
import android.net.http.SslCertificate;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.provider.MediaStore;
import android.print.PrintAttributes;
import android.print.PrintManager;
import android.util.Base64;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;

public class MainActivity extends Activity {
    static final String SETUP_URL = "file:///android_asset/setup.html";
    static final int REQ_CAMERA = 1;
    static final int REQ_FILE = 2;
    static final int REQ_CAMERA_PHOTO = 3;
    static final int REQ_PHOTO = 4;

    WebView web;
    SharedPreferences prefs;
    X509Certificate shopCa;
    PermissionRequest pendingPermission;
    ValueCallback<Uri[]> fileCallback;
    /* Lời nhắn hiện trên trang thiết lập (vd: mất kết nối máy chủ) */
    String setupMessage = "";
    /* Ảnh đang chụp cho ô tải ảnh */
    Uri photoUri;
    /* Đổi giữa trang thiết lập và trang bán hàng thì xoá lịch sử: không xoá thì bấm
       Quay lại cứ nhảy qua nhảy lại hai trang, không bao giờ tới hộp Thoát */
    String clearHistoryAt = "";
    /* Vừa chặn chứng chỉ lạ: lỗi tải trang theo sau không được ghi đè lời báo đó */
    boolean certBlocked;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        prefs = getSharedPreferences("thpos", MODE_PRIVATE);
        shopCa = loadCa();

        web = new WebView(this);
        setContentView(web);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);          // giỏ hàng, mã đăng nhập nằm ở localStorage
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(false);           // trang thiết lập là asset, không cần file://
        s.setAllowContentAccess(true);
        s.setUserAgentString(s.getUserAgentString() + " ThanhHoaPOS/" + BuildInfo.VERSION);
        CookieManager.getInstance().setAcceptCookie(true);
        web.addJavascriptInterface(new Bridge(), "ThPOS");
        web.setWebViewClient(new Client());
        web.setWebChromeClient(new Chrome());

        if (state == null || web.restoreState(state) == null) startApp();
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        web.saveState(out);
    }

    /* ---------------- Địa chỉ đã lưu ---------------- */

    String host() { return prefs.getString("host", ""); }
    int httpPort() { return prefs.getInt("http_port", 5175); }
    int httpsPort() { return prefs.getInt("https_port", 6175); }
    String appUrl() { return "https://" + host() + ":" + httpsPort() + "/"; }

    void startApp() {
        if (host().isEmpty() || shopCa == null) showSetup("");
        else { clearHistoryAt = appUrl(); certBlocked = false; web.loadUrl(appUrl()); }
    }

    void showSetup(String message) {
        setupMessage = message == null ? "" : message;
        clearHistoryAt = SETUP_URL;
        web.loadUrl(SETUP_URL);
    }

    X509Certificate loadCa() {
        String b64 = prefs.getString("ca_der", "");
        if (b64.isEmpty()) return null;
        try { return parseCert(Base64.decode(b64, Base64.DEFAULT)); } catch (Exception e) { return null; }
    }

    static X509Certificate parseCert(byte[] der) throws Exception {
        return (X509Certificate) CertificateFactory.getInstance("X.509")
            .generateCertificate(new ByteArrayInputStream(der));
    }

    static String sha256Colon(byte[] data) throws Exception {
        byte[] d = MessageDigest.getInstance("SHA-256").digest(data);
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < d.length; i++) {
            if (i > 0) sb.append(':');
            sb.append(String.format("%02X", d[i] & 0xff));
        }
        return sb.toString();
    }

    static byte[] httpGet(String url) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(5000);
        c.setReadTimeout(8000);
        c.setInstanceFollowRedirects(false);
        try {
            int code = c.getResponseCode();
            if (code != 200) throw new Exception("Máy chủ trả mã " + code + " cho " + url);
            InputStream in = c.getInputStream();
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) {
                out.write(buf, 0, n);
                if (out.size() > 2_000_000) throw new Exception("Phản hồi quá lớn");
            }
            return out.toByteArray();
        } finally {
            c.disconnect();
        }
    }

    /**
     * Chứng chỉ máy chủ có đáng tin không: đúng địa chỉ đã lưu, còn hạn, do
     * đúng CA của tiệm ký. Chỉ bỏ qua đúng một lỗi "không rõ ai ký" — lỗi
     * sai tên / hết hạn / chứng chỉ hỏng thì vẫn chặn.
     */
    boolean trusted(SslError error) {
        if (shopCa == null) return false;
        if (error.hasError(SslError.SSL_IDMISMATCH) || error.hasError(SslError.SSL_EXPIRED)
            || error.hasError(SslError.SSL_NOTYETVALID) || error.hasError(SslError.SSL_DATE_INVALID)
            || error.hasError(SslError.SSL_INVALID)) return false;
        try {
            Uri u = Uri.parse(error.getUrl());
            if (!host().equalsIgnoreCase(u.getHost())) return false;
            X509Certificate leaf = leafOf(error.getCertificate());
            if (leaf == null) return false;
            leaf.checkValidity();
            leaf.verify(shopCa.getPublicKey());
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    static X509Certificate leafOf(SslCertificate cert) throws Exception {
        if (cert == null) return null;
        if (Build.VERSION.SDK_INT >= 29) return cert.getX509Certificate();
        byte[] der = SslCertificate.saveState(cert).getByteArray("x509-certificate");
        return der == null ? null : parseCert(der);
    }

    boolean isOurPage(Uri u) {
        if (u == null) return false;
        if ("file".equals(u.getScheme())) return true;
        return host().equalsIgnoreCase(u.getHost());
    }

    /* ---------------- Trình duyệt bên trong ---------------- */

    class Client extends WebViewClient {
        @Override
        public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
            if (trusted(error)) { handler.proceed(); return; }
            handler.cancel();
            certBlocked = true;
            showSetup("Chứng chỉ của máy chủ không khớp chứng chỉ tiệm đã lưu trong app. "
                + "Nếu vừa đổi máy chủ hoặc tạo lại chứng chỉ, bấm Kết nối để nhận lại.");
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
            if (!req.isForMainFrame()) return;
            if (certBlocked || SETUP_URL.equals(String.valueOf(req.getUrl()))) return;
            showSetup("Không mở được máy chủ " + host() + ":" + httpsPort()
                + " (" + err.getDescription() + "). Điện thoại có đang bắt Wi-Fi của tiệm không?");
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
            Uri u = req.getUrl();
            if (isOurPage(u)) return false;
            /* Đường ra ngoài (bản đồ, Zalo, gọi điện…) mở bằng app khác */
            try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (ActivityNotFoundException ignored) { }
            return true;
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            if (!clearHistoryAt.isEmpty() && url != null && url.startsWith(clearHistoryAt)) {
                clearHistoryAt = "";
                view.clearHistory();
            }
            /* Trong WebView, window.print() không làm gì — nối sang hộp in của Android */
            if (url != null && url.startsWith("https://")) {
                view.evaluateJavascript(
                    "window.print=function(){ThPOS.print(document.title||'');};", null);
            }
        }
    }

    class Chrome extends WebChromeClient {
        @Override
        public void onPermissionRequest(final PermissionRequest request) {
            runOnUiThread(() -> {
                boolean wantsCamera = false;
                for (String r : request.getResources()) {
                    if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(r)) wantsCamera = true;
                }
                if (!wantsCamera || !isOurPage(request.getOrigin())) { request.deny(); return; }
                if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                    request.grant(new String[] { PermissionRequest.RESOURCE_VIDEO_CAPTURE });
                } else {
                    pendingPermission = request;
                    requestPermissions(new String[] { Manifest.permission.CAMERA }, REQ_CAMERA);
                }
            });
        }

        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
            if (fileCallback != null) fileCallback.onReceiveValue(null);
            fileCallback = callback;
            /* Nút "Chụp ảnh" (capture): mở thẳng máy ảnh. Android 10 trở lên ghi ảnh qua
               MediaStore không cần xin quyền bộ nhớ; máy cũ hơn thì mở trình chọn ảnh. */
            if (params.isCaptureEnabled() && Build.VERSION.SDK_INT >= 29) {
                if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                    if (takePhoto()) return true;
                } else {
                    requestPermissions(new String[] { Manifest.permission.CAMERA }, REQ_CAMERA_PHOTO);
                    return true;
                }
            }
            try {
                startActivityForResult(params.createIntent(), REQ_FILE);
            } catch (ActivityNotFoundException e) {
                fileCallback = null;
                return false;
            }
            return true;
        }
    }

    boolean takePhoto() {
        try {
            ContentValues v = new ContentValues();
            v.put(MediaStore.Images.Media.DISPLAY_NAME, "thpos-" + System.currentTimeMillis() + ".jpg");
            v.put(MediaStore.Images.Media.MIME_TYPE, "image/jpeg");
            v.put(MediaStore.Images.Media.RELATIVE_PATH, "Pictures/ThanhHoaPOS");
            photoUri = getContentResolver().insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, v);
            if (photoUri == null) return false;
            Intent i = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
            i.putExtra(MediaStore.EXTRA_OUTPUT, photoUri);
            i.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivityForResult(i, REQ_PHOTO);
            return true;
        } catch (Exception e) {
            dropPhoto();
            return false;
        }
    }

    /** Bấm huỷ thì bỏ luôn tấm ảnh rỗng vừa tạo sẵn */
    void dropPhoto() {
        if (photoUri != null) {
            try { getContentResolver().delete(photoUri, null, null); } catch (Exception ignored) { }
        }
        photoUri = null;
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] perms, int[] results) {
        if (code == REQ_CAMERA_PHOTO) {
            boolean ok = results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED;
            if ((!ok || !takePhoto()) && fileCallback != null) {
                fileCallback.onReceiveValue(null);
                fileCallback = null;
            }
            return;
        }
        if (code != REQ_CAMERA || pendingPermission == null) return;
        if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) {
            pendingPermission.grant(new String[] { PermissionRequest.RESOURCE_VIDEO_CAPTURE });
        } else {
            pendingPermission.deny();
        }
        pendingPermission = null;
    }

    @Override
    protected void onActivityResult(int code, int result, Intent data) {
        if (code == REQ_FILE && fileCallback != null) {
            fileCallback.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result, data));
            fileCallback = null;
            return;
        }
        if (code == REQ_PHOTO) {
            boolean ok = result == RESULT_OK && photoUri != null;
            if (fileCallback != null) fileCallback.onReceiveValue(ok ? new Uri[] { photoUri } : null);
            fileCallback = null;
            if (!ok) dropPhoto();
            photoUri = null;
            return;
        }
        super.onActivityResult(code, result, data);
    }

    @Override
    public void onBackPressed() {
        if (web.canGoBack()) { web.goBack(); return; }
        String url = web.getUrl();
        if (SETUP_URL.equals(url) && shopCa != null && !host().isEmpty()) { startApp(); return; }
        new AlertDialog.Builder(this)
            .setTitle("Thạnh Hoà POS")
            .setItems(new String[] { "Thoát app", "Đổi máy chủ", "Ở lại" }, (d, which) -> {
                if (which == 0) finish();
                else if (which == 1) showSetup("");
            })
            .show();
    }

    /* ---------------- Cầu nối cho trang thiết lập và lệnh in ---------------- */

    class Bridge {
        /** Thông tin đã lưu, để trang thiết lập điền sẵn */
        @JavascriptInterface
        public String saved() {
            try {
                JSONObject o = new JSONObject();
                o.put("host", host());
                o.put("http_port", httpPort());
                o.put("https_port", httpsPort());
                o.put("fingerprint", prefs.getString("fingerprint", ""));
                o.put("ca_name", prefs.getString("ca_name", ""));
                o.put("message", setupMessage);
                o.put("version", BuildInfo.VERSION);
                return o.toString();
            } catch (Exception e) {
                return "{}";
            }
        }

        /**
         * Hỏi máy chủ qua http: có bật https chưa, cổng nào, chứng chỉ gốc
         * nào. Đối vân tay chứng chỉ tải về với vân tay máy chủ công bố rồi
         * mới lưu. Kết quả gọi lại window.onConnect(json) trên trang.
         */
        @JavascriptInterface
        public void connect(final String hostIn, final String portIn) {
            new Thread(() -> {
                JSONObject out = new JSONObject();
                try {
                    String h = hostIn.trim();
                    if (!h.matches("[0-9A-Za-z.\\-]{1,100}")) throw new Exception("Địa chỉ máy chủ không hợp lệ.");
                    int p = Integer.parseInt(portIn.trim());
                    String base = "http://" + h + ":" + p;
                    JSONObject info = new JSONObject(new String(httpGet(base + "/api/tls-info"), "UTF-8"));
                    if (!info.optBoolean("enabled")) {
                        throw new Exception("Máy chủ chưa bật HTTPS: " + info.optString("error", ""));
                    }
                    int hp = info.getInt("https_port");
                    byte[] der = httpGet(base + "/chung-chi-tiem.crt");
                    X509Certificate ca = parseCert(der);
                    String fp = sha256Colon(der);
                    if (!fp.equalsIgnoreCase(info.optString("ca_fingerprint", ""))) {
                        throw new Exception("Vân tay chứng chỉ tải về không khớp vân tay máy chủ công bố.");
                    }
                    prefs.edit()
                        .putString("host", h).putInt("http_port", p).putInt("https_port", hp)
                        .putString("ca_der", Base64.encodeToString(der, Base64.NO_WRAP))
                        .putString("fingerprint", fp)
                        .putString("ca_name", info.optString("ca_name", ""))
                        .apply();
                    shopCa = ca;
                    setupMessage = "";
                    out.put("ok", true);
                    out.put("fingerprint", fp);
                    out.put("ca_name", info.optString("ca_name", ""));
                    out.put("https_port", hp);
                } catch (Exception e) {
                    try {
                        out.put("ok", false);
                        String m = e.getMessage();
                        if (e instanceof java.net.ConnectException || e instanceof java.net.SocketTimeoutException) {
                            m = "Không gọi được máy chủ. Kiểm tra địa chỉ IP, cổng và Wi-Fi của tiệm.";
                        }
                        out.put("error", m == null ? e.toString() : m);
                    } catch (Exception ignored) { }
                }
                final String js = "window.onConnect && window.onConnect(" + out + ")";
                runOnUiThread(() -> web.evaluateJavascript(js, null));
            }).start();
        }

        /** Vào bán hàng với máy chủ đã lưu */
        @JavascriptInterface
        public void start() { runOnUiThread(MainActivity.this::startApp); }

        /** window.print() của trang → hộp in Android (in đúng vùng in như trên máy tính) */
        @JavascriptInterface
        public void print(final String title) {
            runOnUiThread(() -> {
                PrintManager pm = (PrintManager) getSystemService(PRINT_SERVICE);
                String name = (title == null || title.isEmpty()) ? "Thanh Hoa POS" : title;
                pm.print(name, web.createPrintDocumentAdapter(name), new PrintAttributes.Builder().build());
            });
        }
    }
}
