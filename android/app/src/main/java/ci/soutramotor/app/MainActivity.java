package ci.soutramotor.app;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;

// Localisation partagée : les liens geo: et HTTPS sont réécrits vers l'origine
// unique de la session SOUTRAMOTOR. Le pont FCM natif est injecté dans cette
// même WebView distante : server.url charge ai.studio, pas le dossier dist APK.
public class MainActivity extends BridgeActivity {
    private static final String APP_ORIGIN = "https://soutramotor.ai.studio";
    private static final String SHELL_PARAM = "shell=1.3";

    private static final String PUSH_BOOTSTRAP = """
        (() => {
          if (window.__soutraPushBootstrapInstalled) return;
          window.__soutraPushBootstrapInstalled = true;
          const SUPABASE_URL = 'https://qvnhtxsyyjlzgujxhwap.supabase.co';
          const SUPABASE_KEY = 'sb_publishable_yPpR53m9XsTo6lbX--iWNQ_dT05Ijts';
          let fcmToken = null;
          let permissionRequested = false;
          let registering = false;
          let registeredUserId = null;

          const readSession = () => {
            try {
              const raw = localStorage.getItem('sb-qvnhtxsyyjlzgujxhwap-auth-token');
              return raw ? JSON.parse(raw) : null;
            } catch (_) { return null; }
          };

          const registerToken = async (session) => {
            if (!fcmToken || registering || !session?.access_token || !session?.user?.id) return;
            registering = true;
            try {
              const response = await fetch(SUPABASE_URL + '/rest/v1/rpc/register_device_push_token', {
                method: 'POST',
                headers: {
                  'apikey': SUPABASE_KEY,
                  'Authorization': 'Bearer ' + session.access_token,
                  'Content-Type': 'application/json'
                },
                body: JSON.stringify({ p_token: fcmToken, p_platform: 'android' })
              });
              if (response.ok) registeredUserId = session.user.id;
              else console.warn('[SOUTRAMOTOR] Enregistrement FCM refusé :', response.status);
            } catch (error) {
              console.warn('[SOUTRAMOTOR] Enregistrement FCM indisponible.');
            } finally { registering = false; }
          };

          window.__soutraFcmTokenReady = (token) => {
            if (typeof token !== 'string' || token.length < 30) return;
            fcmToken = token;
            const session = readSession();
            if (session) void registerToken(session);
          };

          const tick = async () => {
            const session = readSession();
            if (!session?.access_token || !session?.user?.id) {
              registeredUserId = null;
              return;
            }
            if (registeredUserId === session.user.id || registering) return;
            try {
              const response = await fetch(
                SUPABASE_URL + '/rest/v1/profiles?id=eq.' + encodeURIComponent(session.user.id) + '&select=role',
                { headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + session.access_token } }
              );
              if (!response.ok) return;
              const rows = await response.json();
              if (!Array.isArray(rows) || rows[0]?.role !== 'courier') {
                registeredUserId = session.user.id;
                return;
              }
              if (fcmToken) {
                void registerToken(session);
              } else if (!permissionRequested && window.SoutraNativePush) {
                permissionRequested = true;
                window.SoutraNativePush.requestPermissionAndGetToken();
              }
            } catch (_) { /* nouvelle tentative au prochain passage */ }
          };

          void tick();
          window.setInterval(() => { void tick(); }, 2500);
        })();
        """;

    private final Handler pushHandler = new Handler(Looper.getMainLooper());
    private SoutraNativePushBridge pushBridge;

    private final Runnable pushBootstrapRunner = new Runnable() {
        @Override public void run() {
            if (getBridge() == null || getBridge().getWebView() == null) {
                pushHandler.postDelayed(this, 500);
                return;
            }
            WebView webView = getBridge().getWebView();
            webView.evaluateJavascript(
                "(document.readyState === 'complete' && location.hostname === 'soutramotor.ai.studio') ? 'ready' : ''",
                value -> {
                    if ("\\"ready\\"".equals(value)) {
                        webView.evaluateJavascript(PUSH_BOOTSTRAP, null);
                    } else {
                        pushHandler.postDelayed(this, 750);
                    }
                }
            );
        }
    };

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (getBridge() != null && getBridge().getWebView() != null) {
            WebView webView = getBridge().getWebView();
            pushBridge = new SoutraNativePushBridge(this, webView);
            webView.addJavascriptInterface(pushBridge, "SoutraNativePush");
        }
        handleLocationIntent(getIntent());
        startPushBootstrap();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleLocationIntent(intent);
        startPushBootstrap();
    }

    @Override
    protected void onResume() {
        super.onResume();
        startPushBootstrap();
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (pushBridge != null) pushBridge.onRequestPermissionsResult(requestCode, grantResults);
    }

    private void startPushBootstrap() {
        pushHandler.removeCallbacks(pushBootstrapRunner);
        pushHandler.postDelayed(pushBootstrapRunner, 900);
    }

    private void handleLocationIntent(Intent intent) {
        if (intent == null || getBridge() == null || getBridge().getWebView() == null) return;
        String url = null;
        if (Intent.ACTION_SEND.equals(intent.getAction())
                && intent.getType() != null && intent.getType().startsWith("text/")) {
            String text = intent.getStringExtra(Intent.EXTRA_TEXT);
            if (text == null) text = intent.getStringExtra(Intent.EXTRA_SUBJECT);
            if (text != null && !text.trim().isEmpty()) {
                url = APP_ORIGIN + "/?text=" + Uri.encode(text.trim()) + "&" + SHELL_PARAM;
            }
        } else if (Intent.ACTION_VIEW.equals(intent.getAction())) {
            Uri data = intent.getData();
            if (data == null) return;
            if ("geo".equals(data.getScheme())) {
                url = geoToAppUrl(data);
            } else if ("https".equals(data.getScheme())) {
                String path = data.getPath() == null ? "/" : data.getPath();
                String query = data.getEncodedQuery();
                url = APP_ORIGIN + path
                    + (query != null && !query.isEmpty()
                        ? "?" + query + "&" + SHELL_PARAM
                        : "?" + SHELL_PARAM);
            }
        }
        if (url != null) {
            final String target = url;
            getBridge().getWebView().post(() -> getBridge().getWebView().loadUrl(target));
        }
    }

    private String geoToAppUrl(Uri data) {
        String coords = null;
        String q = data.getQueryParameter("q");
        if (q != null) {
            String[] qll = q.split("[,(]")[0].trim().split(",");
            if (qll.length >= 2 && isNumber(qll[0]) && isNumber(qll[1])
                    && !(isZero(qll[0]) && isZero(qll[1]))) {
                coords = qll[0].trim() + "," + qll[1].trim();
            }
        }
        if (coords == null) {
            String part = data.getSchemeSpecificPart();
            if (part != null) {
                String[] ll = part.split("\\?")[0].split(",");
                if (ll.length >= 2 && isNumber(ll[0]) && isNumber(ll[1])
                        && !(isZero(ll[0]) && isZero(ll[1]))) {
                    coords = ll[0].trim() + "," + ll[1].trim();
                }
            }
        }
        if (coords == null) {
            return q != null && !q.trim().isEmpty()
                ? APP_ORIGIN + "/?text=" + Uri.encode(q.trim()) + "&" + SHELL_PARAM
                : null;
        }
        String[] ll = coords.split(",");
        return APP_ORIGIN + "/?lat=" + Uri.encode(ll[0])
            + "&lng=" + Uri.encode(ll[1]) + "&cible=retrait&" + SHELL_PARAM;
    }

    private boolean isNumber(String s) {
        try { Double.parseDouble(s.trim()); return true; }
        catch (NumberFormatException e) { return false; }
    }

    private boolean isZero(String s) {
        try { return Double.parseDouble(s.trim()) == 0.0; }
        catch (NumberFormatException e) { return false; }
    }
}
