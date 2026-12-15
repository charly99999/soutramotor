package ci.soutramotor.app;

import android.Manifest;
import android.app.Activity;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Build;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import com.google.firebase.messaging.FirebaseMessaging;
import org.json.JSONObject;

public class SoutraNativePushBridge {
    private static final int REQUEST_NOTIFICATIONS = 9413;
    private final Activity activity;
    private final WebView webView;
    private boolean permissionPending = false;

    public SoutraNativePushBridge(Activity activity, WebView webView) {
        this.activity = activity;
        this.webView = webView;
    }

    @JavascriptInterface
    public void requestPermissionAndGetToken() {
        activity.runOnUiThread(() -> {
            createOfferChannel();
            if (Build.VERSION.SDK_INT >= 33 &&
                ContextCompat.checkSelfPermission(activity, Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) {
                if (permissionPending) return;
                permissionPending = true;
                ActivityCompat.requestPermissions(
                    activity,
                    new String[] { Manifest.permission.POST_NOTIFICATIONS },
                    REQUEST_NOTIFICATIONS
                );
            } else {
                fetchToken();
            }
        });
    }

    public void onRequestPermissionsResult(int requestCode, int[] grantResults) {
        if (requestCode != REQUEST_NOTIFICATIONS) return;
        permissionPending = false;
        if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            fetchToken();
        } else {
            notifyJavaScript(null);
        }
    }

    private void fetchToken() {
        FirebaseMessaging.getInstance().getToken()
            .addOnSuccessListener(this::notifyJavaScript)
            .addOnFailureListener(error -> notifyJavaScript(null));
    }

    private void notifyJavaScript(String token) {
        String value = token == null ? "null" : JSONObject.quote(token);
        webView.post(() -> webView.evaluateJavascript(
            "window.__soutraFcmTokenReady && window.__soutraFcmTokenReady(" + value + ")",
            null
        ));
    }

    private void createOfferChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager =
            (NotificationManager) activity.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null ||
            manager.getNotificationChannel(SoutraFirebaseMessagingService.CHANNEL_ID) != null) return;
        NotificationChannel channel = new NotificationChannel(
            SoutraFirebaseMessagingService.CHANNEL_ID,
            "Offres de livraison",
            NotificationManager.IMPORTANCE_HIGH
        );
        channel.setDescription("Alertes immédiates lorsqu’une course est proposée au livreur.");
        channel.enableVibration(true);
        manager.createNotificationChannel(channel);
    }
}
