package com.hydrogen.music;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.util.Base64;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/** 本地封面、下载标签和媒体通知按各自的显示尺寸解码，避免加载原始大图。 */
final class CoverArt {
    private static final int MAX_BYTES = 8 * 1024 * 1024;

    private CoverArt() {}

    static byte[] read(String url) throws IOException {
        if (url.startsWith("data:image/")) {
            int marker = url.indexOf(";base64,");
            if (marker < 0 || url.length() > MAX_BYTES * 4 / 3 + 128) throw new IOException("Invalid artwork");
            return Base64.decode(url.substring(marker + 8), Base64.DEFAULT);
        }
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        try {
            connection.setConnectTimeout(6000);
            connection.setReadTimeout(6000);
            if (connection.getContentLengthLong() > MAX_BYTES) throw new IOException("Artwork too large");
            try (InputStream input = connection.getInputStream()) {
                ByteArrayOutputStream bytes = new ByteArrayOutputStream();
                byte[] buffer = new byte[16384];
                int count;
                while ((count = input.read(buffer)) != -1) {
                    if (bytes.size() + count > MAX_BYTES) throw new IOException("Artwork too large");
                    bytes.write(buffer, 0, count);
                }
                return bytes.toByteArray();
            }
        } finally {
            connection.disconnect();
        }
    }

    private static BitmapFactory.Options bounds(byte[] data, int limit) throws IOException {
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(data, 0, data.length, options);
        if (options.outWidth <= 0 || options.outHeight <= 0) throw new IOException("Invalid artwork");
        options.inJustDecodeBounds = false;
        options.inSampleSize = 1;
        int size = Math.max(options.outWidth, options.outHeight);
        while (size / options.inSampleSize > limit) options.inSampleSize *= 2;
        return options;
    }

    static Bitmap notification(String url) throws IOException {
        byte[] data = read(url);
        return BitmapFactory.decodeByteArray(data, 0, data.length, bounds(data, 512));
    }

    static byte[] forTag(String url) throws IOException {
        byte[] data = read(url);
        BitmapFactory.Options options = bounds(data, 2048);
        if (options.inSampleSize == 1 && ("image/jpeg".equals(options.outMimeType)
                || "image/png".equals(options.outMimeType))) return data;
        return jpeg(data, options);
    }

    static String dataUrl(byte[] data) throws IOException {
        BitmapFactory.Options options = bounds(data, 1024);
        String type = options.outMimeType;
        if (options.inSampleSize > 1 || data.length > 512 * 1024) {
            data = jpeg(data, options);
            type = "image/jpeg";
        }
        return "data:" + type + ";base64," + Base64.encodeToString(data, Base64.NO_WRAP);
    }

    private static byte[] jpeg(byte[] data, BitmapFactory.Options options) throws IOException {
        Bitmap bitmap = BitmapFactory.decodeByteArray(data, 0, data.length, options);
        if (bitmap == null) throw new IOException("Could not decode artwork");
        try {
            ByteArrayOutputStream output = new ByteArrayOutputStream();
            if (!bitmap.compress(Bitmap.CompressFormat.JPEG, 85, output)) throw new IOException("Could not encode artwork");
            return output.toByteArray();
        } finally {
            bitmap.recycle();
        }
    }
}
