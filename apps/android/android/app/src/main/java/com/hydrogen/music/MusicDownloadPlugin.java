package com.hydrogen.music;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.DocumentsContract;
import android.provider.DocumentsContract.Document;
import android.provider.MediaStore;
import android.util.AtomicFile;
import android.util.Log;
import android.webkit.MimeTypeMap;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.IOException;
import java.io.InterruptedIOException;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.text.Normalizer;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** JS 队列一次只派发一首。无论成功、失败还是取消，均在释放资源后通知队列继续。 */
@CapacitorPlugin(name = "MusicDownload")
public class MusicDownloadPlugin extends Plugin {
    private static final int BUFFER_SIZE = 64 * 1024;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private volatile boolean cancelled;
    private volatile boolean paused;
    private volatile HttpURLConnection connection;

    @PluginMethod
    public void getStorageSupport(PluginCall call) {
        JSObject result = new JSObject();
        result.put("publicDownloads", Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q);
        call.resolve(result);
    }

    @PluginMethod
    public void download(PluginCall call) {
        // 先初始化再入队，避免后台线程覆盖刚收到的暂停或取消。
        paused = false;
        cancelled = false;
        JSObject options = call.getData();
        worker.execute(() -> runDownload(options));
        call.resolve();
    }

    @PluginMethod
    public void pause(PluginCall call) {
        paused = true;
        call.resolve();
    }

    @PluginMethod
    public synchronized void resume(PluginCall call) {
        paused = false;
        notifyAll();
        call.resolve();
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        cancelDownload();
        call.resolve();
    }

    private synchronized void cancelDownload() {
        cancelled = true;
        paused = false;
        notifyAll();
        HttpURLConnection pending = connection;
        if (pending != null) pending.disconnect();
    }

    @Override
    protected void handleOnDestroy() {
        cancelDownload();
        worker.shutdownNow();
        super.handleOnDestroy();
    }

    private synchronized void checkDownload() throws IOException {
        while (paused && !cancelled) {
            try {
                wait();
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
                throw new InterruptedIOException();
            }
        }
        if (cancelled) throw new InterruptedIOException();
    }

    private void runDownload(JSObject options) {
        File temp = null;
        try {
            String folder = options.getString("folder", "");
            Uri tree = folder.isEmpty() ? null : Uri.parse(folder);
            if (tree == null && Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
                notifyError("noSavePath");
                return;
            }
            if (tree != null) {
                try {
                    MusicDocuments.requireDirectory(getContext().getContentResolver(), tree, true);
                } catch (Exception error) {
                    notifyError("downloadPathUnavailable");
                    return;
                }
            }
            String title = options.getString("name", "未知歌曲");
            String ext = normalizeExt(options.getString("type", "mp3"));
            String id = options.getString("id", "");
            temp = File.createTempFile("hm_dl_", "." + ext, getContext().getCacheDir());
            downloadToFile(options.getString("url"), temp, id);
            checkDownload();
            ext = DownloadTags.audioExtension(temp, ext);

            byte[] cover = null;
            String coverUrl = options.getString("coverUrl", "");
            if (!coverUrl.isEmpty()) {
                try {
                    cover = CoverArt.forTag(coverUrl);
                } catch (IOException | RuntimeException error) {
                    Log.w("MusicDownload", "Could not load artwork", error);
                }
            }
            JSObject lyrics = options.getJSObject("lyrics", new JSObject());
            String sidecar = options.optBoolean("saveLyricFile") ? lyrics.getString("lrc", "") : "";
            String artists = joinArtists(options);
            DownloadTags tags = new DownloadTags(title, artists, options.getString("album", ""),
                    lyrics.getString("embedded", ""), cover);
            checkDownload();
            try (InputStream audio = openAudio(temp, ext, tags)) {
                Destination destination = new Destination(tree, sanitizeFileName(title),
                        options.optBoolean("createSongFolder"));
                Uri saved = destination.save(destination.stem + "." + ext, audio);
                if (cover != null) {
                    try {
                        writePrivateCover(saved, cover);
                    } catch (Exception error) {
                        Log.w("MusicDownload", "Could not save private cover", error);
                    }
                }
                if (!sidecar.isEmpty()) {
                    try {
                        String name = MusicDocuments.displayName(getContext().getContentResolver(), saved);
                        int dot = name.lastIndexOf('.');
                        String lyricName = (dot > 0 ? name.substring(0, dot) : name) + ".lrc";
                        Uri lyric = destination.save(lyricName, new ByteArrayInputStream(sidecar.getBytes(StandardCharsets.UTF_8)));
                        getContext().getSharedPreferences("download_lyrics", Context.MODE_PRIVATE).edit()
                                .putString(MusicDocuments.assetKey(getContext(), saved), lyric.toString()).apply();
                    } catch (Exception error) {
                        Log.w("MusicDownload", "Could not save lyrics", error);
                        notifyError("lyricSaveFailed");
                    }
                }
                notifyProgress(id, 100);
            } catch (Exception error) {
                if (!cancelled) Log.w("MusicDownload", "Could not save audio", error);
                notifyError(cancelled ? "cancelled" : "downloadPathUnavailable");
            }
        } catch (Exception error) {
            if (!cancelled) Log.w("MusicDownload", "Download failed", error);
            notifyError(cancelled ? "cancelled" : "downloadFailed");
        } finally {
            if (temp != null && !temp.delete()) Log.w("MusicDownload", "Could not remove temporary audio");
            notifyListeners("downloadNext", new JSObject());
        }
    }

    private InputStream openAudio(File temp, String ext, DownloadTags tags) throws IOException {
        try {
            return tags.open(temp, ext);
        } catch (IOException | RuntimeException error) {
            Log.w("MusicDownload", "Keeping original audio tags", error);
            return new FileInputStream(temp);
        }
    }

    private void downloadToFile(String url, File target, String id) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        connection = conn;
        try {
            checkDownload();
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(30000);
            conn.setRequestProperty("User-Agent", "HydrogenMusic/1.0 (Android)");
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) throw new IOException("HTTP " + code);
            long total = conn.getContentLengthLong();
            long read = 0;
            int lastPercent = -1;
            try (InputStream in = conn.getInputStream(); OutputStream out = new FileOutputStream(target)) {
                byte[] buffer = new byte[BUFFER_SIZE];
                int len;
                while ((len = in.read(buffer)) != -1) {
                    checkDownload();
                    out.write(buffer, 0, len);
                    read += len;
                    if (total > 0) {
                        int percent = (int) Math.min(99, read * 100 / total);
                        if (percent != lastPercent) notifyProgress(id, lastPercent = percent);
                    }
                }
            }
            if (read == 0 || (total >= 0 && read != total)) throw new IOException("Incomplete audio");
        } finally {
            connection = null;
            conn.disconnect();
        }
    }

    private void writePrivateCover(Uri audio, byte[] bytes) throws IOException {
        File cover = MusicDocuments.coverFile(getContext(), MusicDocuments.assetKey(getContext(), audio));
        AtomicFile file = new AtomicFile(cover);
        FileOutputStream out = file.startWrite();
        try {
            out.write(bytes);
            file.finishWrite(out);
        } catch (IOException error) {
            file.failWrite(out);
            throw error;
        }
    }

    /** SAF 使用真实的 document URI，系统 Download 则使用 MediaStore 的相对路径。 */
    private final class Destination {
        final ContentResolver resolver = getContext().getContentResolver();
        final Uri parent;
        final String relativePath;
        final String stem;

        Destination(Uri tree, String title, boolean createFolder) throws IOException {
            Uri dir = tree == null ? null : MusicDocuments.root(tree);
            if (dir != null && createFolder) dir = songDirectory(dir, title);
            parent = dir;
            relativePath = Environment.DIRECTORY_DOWNLOADS + "/" + (createFolder ? title + "/" : "");
            // 即使不写外置歌词，也要避开同名 LRC、TXT 和不同格式的音频。
            Set<String> used = new HashSet<>();
            try (Cursor rows = queryExistingNames(title)) {
                if (rows == null) throw new IOException("Cannot list download directory");
                String prefix = normalized(title);
                while (rows.moveToNext()) {
                    String name = normalized(rows.getString(0));
                    int dot = name.lastIndexOf('.');
                    if (dot > 0 && name.startsWith(prefix)) used.add(name.substring(0, dot));
                }
            }
            stem = unusedName(title, used);
        }

        private Cursor queryExistingNames(String title) throws IOException {
            if (parent != null) {
                return resolver.query(childrenOf(parent), new String[]{Document.COLUMN_DISPLAY_NAME}, null, null, null);
            }
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) throw new IOException("Choose a download folder");
            return resolver.query(MediaStore.Files.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY),
                    new String[]{MediaStore.MediaColumns.DISPLAY_NAME},
                    MediaStore.MediaColumns.RELATIVE_PATH + "=? AND " + MediaStore.MediaColumns.DISPLAY_NAME + " LIKE ?",
                    new String[]{relativePath, title + "%"}, null);
        }

        private Uri childrenOf(Uri dir) {
            return DocumentsContract.buildChildDocumentsUriUsingTree(dir, DocumentsContract.getDocumentId(dir));
        }

        private Uri songDirectory(Uri dir, String title) throws IOException {
            String[] columns = {Document.COLUMN_DISPLAY_NAME, Document.COLUMN_DOCUMENT_ID, Document.COLUMN_MIME_TYPE};
            Set<String> occupied = new HashSet<>();
            try (Cursor rows = resolver.query(childrenOf(dir), columns, null, null, null)) {
                if (rows == null) throw new IOException("Cannot list download directory");
                while (rows.moveToNext()) {
                    String name = normalized(rows.getString(0));
                    if (Document.MIME_TYPE_DIR.equals(rows.getString(2)) && name.equals(normalized(title))) {
                        return DocumentsContract.buildDocumentUriUsingTree(dir, rows.getString(1));
                    }
                    occupied.add(name);
                }
            }
            Uri created = DocumentsContract.createDocument(resolver, dir, Document.MIME_TYPE_DIR, unusedName(title, occupied));
            if (created == null) throw new IOException("Cannot create song directory");
            return created;
        }

        Uri save(String name, InputStream source) throws IOException {
            checkDownload();
            Uri created;
            if (parent != null) {
                created = DocumentsContract.createDocument(resolver, parent, guessMime(name), name);
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ContentValues values = new ContentValues();
                values.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
                values.put(MediaStore.MediaColumns.MIME_TYPE, guessMime(name));
                values.put(MediaStore.MediaColumns.RELATIVE_PATH, relativePath);
                values.put(MediaStore.MediaColumns.IS_PENDING, 1);
                created = resolver.insert(MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY), values);
            } else {
                throw new IOException("Choose a download folder");
            }
            if (created == null) throw new IOException("Could not create " + name);
            try {
                try (OutputStream out = resolver.openOutputStream(created, "w")) {
                    if (out == null) throw new IOException("Could not open " + name);
                    byte[] buffer = new byte[BUFFER_SIZE];
                    int len;
                    while ((len = source.read(buffer)) != -1) {
                        checkDownload();
                        out.write(buffer, 0, len);
                    }
                }
                checkDownload();
                if (parent == null) {
                    ContentValues done = new ContentValues();
                    done.put(MediaStore.MediaColumns.IS_PENDING, 0);
                    if (resolver.update(created, done, null, null) != 1) throw new IOException("Could not publish " + name);
                }
                return created;
            } catch (Exception error) {
                try {
                    if (parent == null) resolver.delete(created, null, null);
                    else DocumentsContract.deleteDocument(resolver, created);
                } catch (Exception cleanupError) {
                    error.addSuppressed(cleanupError);
                }
                throw error;
            }
        }
    }

    private static String normalized(String value) {
        return Normalizer.normalize(value, Normalizer.Form.NFC).toLowerCase(Locale.ROOT);
    }

    private static String unusedName(String title, Set<String> occupied) {
        String name = title;
        for (int n = 1; occupied.contains(normalized(name)); n++) name = title + " (" + n + ")";
        return name;
    }

    private void notifyProgress(String id, int percent) {
        JSObject data = new JSObject();
        data.put("id", id);
        data.put("percent", percent);
        notifyListeners("downloadProgress", data);
    }

    private void notifyError(String code) {
        JSObject data = new JSObject();
        data.put("code", code);
        notifyListeners("downloadError", data);
    }

    private String joinArtists(JSObject options) {
        org.json.JSONArray artists = options.optJSONArray("artists");
        if (artists == null) return options.getString("artists", "");
        StringBuilder result = new StringBuilder();
        for (int i = 0; i < artists.length(); i++) {
            String name = artists.optString(i, "").trim();
            if (name.isEmpty()) continue;
            if (result.length() > 0) result.append(" / ");
            result.append(name);
        }
        return result.toString();
    }

    private String normalizeExt(String type) {
        String ext = type.toLowerCase(Locale.ROOT).trim();
        if (ext.startsWith(".")) ext = ext.substring(1);
        return ext.matches("[a-z0-9]{1,8}") ? ext : "mp3";
    }

    private String sanitizeFileName(String name) {
        String cleaned = name.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_").trim();
        // 给扩展名和重名后缀留空间，避免在 UTF-8 字符中间截断。
        byte[] bytes = cleaned.getBytes(StandardCharsets.UTF_8);
        if (bytes.length > 224) {
            int end = 224;
            while ((bytes[end] & 0xc0) == 0x80) end--;
            cleaned = new String(bytes, 0, end, StandardCharsets.UTF_8);
        }
        cleaned = cleaned.replaceAll("^[. ]+|[. ]+$", "");
        return cleaned.isEmpty() ? "未知歌曲" : cleaned;
    }

    private String guessMime(String fileName) {
        String lower = fileName.toLowerCase(Locale.ROOT);
        // MediaStore uses its own MIME map to split the extension when it renames duplicate files.
        String ext = lower.substring(lower.lastIndexOf('.') + 1);
        String platformMime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
        if (platformMime != null && platformMime.startsWith("audio/")) return platformMime;
        if (lower.endsWith(".mp3")) return "audio/mpeg";
        if (lower.endsWith(".flac")) return "audio/flac";
        if (lower.endsWith(".m4a")) return "audio/mp4";
        if (lower.endsWith(".wav")) return "audio/wav";
        if (lower.endsWith(".ogg")) return "audio/ogg";
        if (lower.endsWith(".opus")) return "audio/opus";
        if (lower.endsWith(".wma")) return "audio/x-ms-wma";
        if (lower.endsWith(".ape")) return "audio/x-ape";
        // 歌词：给 lrc 一个明确的 mime，别用 text/plain ——
        // 系统的 MimeTypeMap 把 text/plain 映射成 .txt，会让落盘文件变成
        // "xxx.lrc.txt"（实测）。
        if (lower.endsWith(".lrc")) return "application/lrc";
        return "application/octet-stream";
    }
}
