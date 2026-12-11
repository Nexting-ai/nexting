package org.agentcontrol.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.text.InputType;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import androidx.browser.customtabs.CustomTabsIntent;
import com.google.zxing.BarcodeFormat;
import com.journeyapps.barcodescanner.ScanOptions;
import com.google.zxing.client.android.Intents;
import java.net.URI;
import java.util.Locale;

/** Only the public origin is remembered. The browser owns the scoped device grant. */
public final class SelfHostedSessionsActivity extends Activity {
    private static final String STORE = "agent-control-server";
    private static final int SCAN = 301;
    private boolean chinese;
    private TextView status;
    private EditText input;

    private String label(String en, String zh) { return chinese ? zh : en; }

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        chinese = getIntent().getBooleanExtra("chinese", Locale.getDefault().getLanguage().equals("zh"));
        draw();
    }
    private void draw() {
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        int margin = Math.round(20 * getResources().getDisplayMetrics().density);
        layout.setPadding(margin, margin * 2, margin, margin);
        TextView title = new TextView(this);
        title.setText(label("Self-hosted sessions", "自建服务器会话"));
        title.setTextSize(24);
        layout.addView(title);
        String saved = getSharedPreferences(STORE, MODE_PRIVATE).getString("origin", "");
        if (parse(saved, false) != null) {
            button(layout, label("Open conversations", "打开会话") + " · " + Uri.parse(saved).getAuthority(), v -> open(saved));
        }
        button(layout, label("Scan pairing code", "扫描配对码"), v -> {
            ScanOptions options = new ScanOptions().setDesiredBarcodeFormats(BarcodeFormat.QR_CODE.name())
                    .setPrompt(label("Scan the code from your server", "扫描自建服务器上的配对码"))
                    .setBeepEnabled(false).setBarcodeImageEnabled(false).setOrientationLocked(false);
            startActivityForResult(options.createScanIntent(this), SCAN);
        });
        input = new EditText(this);
        input.setSingleLine(true);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        input.setSaveEnabled(false);
        input.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        input.setHint(label("Or paste a pairing link", "或粘贴配对链接"));
        layout.addView(input);
        button(layout, label("Connect", "连接"), v -> { String value = input.getText().toString(); input.setText(""); confirm(value); });
        status = new TextView(this);
        layout.addView(status);
        button(layout, label("Close", "关闭"), v -> finish());
        setContentView(layout);
    }
    private void button(LinearLayout parent, String title, View.OnClickListener action) {
        Button b = new Button(this);
        b.setText(title);
        b.setOnClickListener(action);
        parent.addView(b);
    }
    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == SCAN && result == RESULT_OK) {
            String contents = data == null ? null : data.getStringExtra(Intents.Scan.RESULT);
            if (contents != null) confirm(contents);
        }
    }
    /** One label under the connect service's zone, e.g. k3f9x2.oss.example.com.
     *  Nexting's product hosts never match. */
    static boolean isTunnelAddress(String host, String zone) {
        String parent = zone.toLowerCase(Locale.ROOT).replaceAll("^\\.+|\\.+$", "");
        if (parent.isEmpty() || !host.endsWith("." + parent)) return false;
        // Nexting's own product hosts are never an address, whatever the zone.
        if (host.matches("(?:(?:api|bridge|media)\\.)?(?:nexting|pinclaw)\\.ai")) return false;
        return host.substring(0, host.length() - parent.length() - 1).matches("[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?");
    }
    static URI parse(String text, boolean invitation) {
        try {
            URI uri = new URI(text);
            String host = uri.getHost();
            if (!"https".equals(uri.getScheme()) || host == null || uri.getRawUserInfo() != null ||
                uri.getRawQuery() != null || !(uri.getRawPath().isEmpty() || uri.getRawPath().equals("/"))) return null;
            host = host.toLowerCase(Locale.ROOT).replaceFirst("\\.$", "");
            if ((host.equals("nexting.ai") || host.endsWith(".nexting.ai") || host.equals("pinclaw.ai") || host.endsWith(".pinclaw.ai")) &&
                !isTunnelAddress(host, BuildConfig.TUNNEL_ZONE)) return null;
            String fragment = uri.getRawFragment();
            return (invitation ? fragment != null && fragment.matches("invite=[A-Za-z0-9_-]{43}") : fragment == null) ? uri : null;
        } catch (Exception invalid) { return null; }
    }
    private void confirm(String value) {
        URI uri = parse(value, true);
        if (uri == null) { status.setText(label("Scan a fresh pairing code from your server.", "请扫描自建服务器上新生成的配对码。")); return; }
        new AlertDialog.Builder(this)
            .setTitle(label("Connect to this server?", "连接到这台服务器？"))
            .setMessage(uri.getRawAuthority())
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(label("Connect", "连接"), (d, which) -> {
                getSharedPreferences(STORE, MODE_PRIVATE).edit().putString("origin", "https://" + uri.getRawAuthority() + "/").apply();
                draw(); open(value);
            }).show();
    }
    private void open(String value) {
        try { new CustomTabsIntent.Builder().setShowTitle(true).build().launchUrl(this, Uri.parse(value)); }
        catch (android.content.ActivityNotFoundException missing) {
            status.setText(label("Install a browser to open your conversations.", "请安装支持 HTTPS 的浏览器以打开会话。"));
        }
    }
}
