package ci.soutramotor.app;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.util.Log;
import com.getcapacitor.BridgeActivity;

// Localisation partagÃ©e : geo: (WhatsApp/Maps), https://www.soutramotor.com/?lat=&lng= ou partage texte.
// ORIGINE UNIQUE : la WebView charge https://www.soutramotor.com (session Supabase dans ce localStorage).
//
// Blindage 1.4.4 (15 dÃ©c. 2026) : plus AUCUNE exception de traitement d'intent ne peut faire
// fermer l'application au dÃ©marrage. Chaque Ã©tape est protÃ©gÃ©e, et le chargement d'URL est
// reportÃ© aprÃ¨s l'initialisation complÃ¨te de la WebView.
public class MainActivity extends BridgeActivity {
    private static final String TAG = "SOUTRAMOTOR";
    private static final String APP_ORIGIN = "https://www.soutramotor.com";
    private static final String SHELL_PARAM = "shell=1.4.5";

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        try {
            handleLocationIntent(getIntent());
        } catch (Throwable t) {
            Log.e(TAG, "Intent de dÃ©marrage ignorÃ©", t);
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        try {
            setIntent(intent);
            handleLocationIntent(intent);
        } catch (Throwable t) {
            Log.e(TAG, "Nouvel intent ignorÃ©", t);
        }
    }

    private void handleLocationIntent(Intent intent) {
        try {
            if (intent == null) return;
            String url = buildUrl(intent);
            if (url == null) return;
            final String target = url;
            final android.webkit.WebView webView = getBridge() == null ? null : getBridge().getWebView();
            if (webView == null) {
                Log.w(TAG, "WebView pas encore prÃªte : lien ignorÃ©");
                return;
            }
            webView.post(() -> {
                try {
                    webView.loadUrl(target);
                } catch (Throwable t) {
                    Log.e(TAG, "Chargement du lien impossible", t);
                }
            });
        } catch (Throwable t) {
            Log.e(TAG, "Traitement d'intent impossible", t);
        }
    }

    private String buildUrl(Intent intent) {
        if (Intent.ACTION_SEND.equals(intent.getAction())
                && intent.getType() != null && intent.getType().startsWith("text/")) {
            String text = intent.getStringExtra(Intent.EXTRA_TEXT);
            if (text == null) text = intent.getStringExtra(Intent.EXTRA_SUBJECT);
            if (text != null && !text.trim().isEmpty()) {
                return APP_ORIGIN + "/?text=" + Uri.encode(text.trim()) + "&" + SHELL_PARAM;
            }
            return null;
        }
        if (Intent.ACTION_VIEW.equals(intent.getAction())) {
            Uri data = intent.getData();
            if (data == null) return null;
            if ("geo".equals(data.getScheme())) {
                return geoToAppUrl(data);
            }
            if ("https".equals(data.getScheme())) {
                String path = data.getPath() == null ? "/" : data.getPath();
                String query = data.getEncodedQuery();
                return APP_ORIGIN + path
                    + (query != null && !query.isEmpty()
                        ? "?" + query + "&" + SHELL_PARAM
                        : "?" + SHELL_PARAM);
            }
        }
        return null;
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
        try {
            Double.parseDouble(s.trim());
            return true;
        } catch (NumberFormatException e) {
            return false;
        }
    }

    private boolean isZero(String s) {
        try {
            return Double.parseDouble(s.trim()) == 0.0;
        } catch (NumberFormatException e) {
            return false;
        }
    }
}
