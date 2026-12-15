package ci.soutramotor.app;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

// Localisation partagée : un lien geo: (WhatsApp/Maps, y compris
// geo:0,0?q=lat,lng), un lien https://www.soutramotor.com/?lat=&lng= ou un
// partage texte ACTION_SEND (WhatsApp/Maps → SOUTRAMOTOR) ouvre l'app avec
// le point prérempli (paramètres lus par src/lib/shareLocation.ts).
//
// ORIGINE UNIQUE (audit post-GPS, critique) : la WebView charge
// https://soutramotor.ai.studio (capacitor.config.ts server.url) et la
// session Supabase vit dans le localStorage de CETTE origine. Charger
// www.soutramotor.com dans la WebView changeait d'origine et perdait la
// session (utilisateur déconnecté). Tous les intents sont donc réécrits
// vers l'origine ai.studio, chemin et paramètres conservés.
public class MainActivity extends BridgeActivity {
    private static final String APP_ORIGIN = "https://soutramotor.ai.studio";
    private static final String SHELL_PARAM = "shell=1.3";

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(SoutraPushPlugin.class);
        super.onCreate(savedInstanceState);
        handleLocationIntent(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleLocationIntent(intent);
    }

    private void handleLocationIntent(Intent intent) {
        if (intent == null || getBridge() == null || getBridge().getWebView() == null) return;
        String url = null;
        if (Intent.ACTION_SEND.equals(intent.getAction())
                && intent.getType() != null && intent.getType().startsWith("text/")) {
            // Partage texte (WhatsApp/Maps) : le texte partagé part tel quel
            // dans ?text=, l'app y extrait le lien/les coordonnées.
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
                // Réécriture vers l'origine de la session (voir en-tête).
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

    // geo:lat,lng, geo:lat,lng?q=label et geo:0,0?q=lat,lng (format réel
    // WhatsApp/Maps : 0,0 est un placeholder, le point est dans q).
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
            // Nom de lieu sans coordonnées : l'app cherchera le texte.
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
