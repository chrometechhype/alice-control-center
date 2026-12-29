package com.chrometechhype.alicecontrolcenter;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.webkit.JavascriptInterface;

import androidx.core.content.FileProvider;

import java.io.File;

/**
 * JS bridge for self-update. The backend writes the verified APK into files/apk, which is the only
 * folder this bridge will expose. Everything else is rejected before the file is ever handed to
 * Android's package installer.
 */
public class AccAndroid {
    private final MainActivity activity;

    AccAndroid(MainActivity activity) {
        this.activity = activity;
    }

    @JavascriptInterface
    public boolean canInstallApk() {
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.O
                || activity.getPackageManager().canRequestPackageInstalls();
    }

    @JavascriptInterface
    public String installApk(String path) {
        Context context = activity.getApplicationContext();
        try {
            File apkDir = new File(context.getFilesDir(), "apk").getCanonicalFile();
            File file = new File(path).getCanonicalFile();
            String prefix = apkDir.getPath() + File.separator;
            if (!file.getPath().startsWith(prefix) || !file.getName().endsWith(".apk") || !file.isFile()) {
                return "APK не найден в папке обновлений.";
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                    && !context.getPackageManager().canRequestPackageInstalls()) {
                return "permission";
            }
            Uri uri = FileProvider.getUriForFile(context, context.getPackageName() + ".fileprovider", file);
            activity.runOnUiThread(() -> {
                Intent intent = new Intent(Intent.ACTION_VIEW);
                intent.setDataAndType(uri, "application/vnd.android.package-archive");
                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                activity.startActivity(intent);
            });
            return "ok";
        } catch (Exception error) {
            String detail = error.getMessage();
            return "Не удалось открыть установщик" + (detail == null ? "." : ": " + detail);
        }
    }

    @JavascriptInterface
    public void openInstallSettings() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        activity.runOnUiThread(() -> {
            Intent intent = new Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + activity.getPackageName()));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            activity.startActivity(intent);
        });
    }
}
