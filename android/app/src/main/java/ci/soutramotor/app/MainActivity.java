package ci.soutramotor.app;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

// Localisation partagée : un lien geo:lat,lng (WhatsApp/Maps) ou un lien
// https://www.soutramotor.com/?lat=&lng= ouvre l'app avec le point
// prérempli (paramètres lus par src/lib/shareLocation.ts).
public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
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
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction())) return;
        Uri data = intent.getData();
        if (data == null || getBridge() == null || getBridge().getWebView() == null) return;
        String url = null;
        if ("geo".equals(data.getScheme())) {
            String part = data.getSchemeSpecificPart();
            if (part != null) {
                String coords = part.split("\\?")[0];
                String[] ll = coords.split(",");
                if (ll.length >= 2) {
                    url = "https://www.soutramotor.com/?lat=" + Uri.encode(ll[0].trim())
                        + "&lng=" + Uri.encode(ll[1].trim()) + "&cible=retrait";
                }
            }
        } else if ("https".equals(data.getScheme())) {
            url = data.toString();
        }
        if (url != null) {
            final String target = url;
            getBridge().getWebView().post(() -> getBridge().getWebView().loadUrl(target));
        }
    }
}
