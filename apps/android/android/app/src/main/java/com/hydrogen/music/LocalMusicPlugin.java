package com.hydrogen.music;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.UriPermission;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.MediaMetadataRetriever;
import android.net.Uri;
import android.os.Build;
import android.provider.DocumentsContract;
import android.provider.OpenableColumns;
import android.provider.DocumentsContract.Document;
import android.util.AtomicFile;
import android.util.Base64;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.FileInputStream;
import java.util.HashMap;
import java.util.Map;
import java.util.ArrayDeque;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ConcurrentHashMap;
import android.util.Log;
import android.provider.MediaStore;
import java.io.InputStream;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;

/**
 * Android 本地音乐：用系统的「目录选择器」授权一个目录，再扫描其中的音频文件。
 *
 * 为什么必须走原生：
 *   1) 安卓是分区存储，应用不能像桌面那样用文件路径遍历任意目录。唯一正规途径是
 *      SAF（Storage Access Framework）——ACTION_OPEN_DOCUMENT_TREE 让用户选目录并授权，
 *      URI 还必须持久化（takePersistableUriPermission）才能跨重启使用。
 *   2) 标题/歌手/专辑/内嵌封面/时长要用 MediaMetadataRetriever 读，WebView 里没有这些能力。
 *
 * 刻意**不引入 androidx.documentfile**：本工程不跑 cap sync，新增依赖要走 Gradle 联网
 * 拉取，容易在离线环境构建失败。这里用系统自带的 DocumentsContract 直接递归，
 * 只依赖 Android framework 本身。
 *
 * 返回的数据结构与桌面端 dirTree.js 保持一致（folder / music 节点），
 * 这样前端 locaMusic.js 的解析、分类、文件夹索引都能直接复用，不必为安卓另写一套。
 *
 * JS 侧调用：
 *   LocalMusic.pickFolder()   → 打开目录选择器；resolve { uri, name }
 *   LocalMusic.getFolder()    → 返回已授权目录 { uri, name }，未设置时返回 {}
 *   LocalMusic.clearFolder()  → 清除授权
 *   LocalMusic.scan({ type, folders }) → 扫描；resolve { type, count, metadata }
 */
@CapacitorPlugin(name = "LocalMusic")
public class LocalMusicPlugin extends Plugin {

    private static final String PREFS = "hydrogen_local_music";
    private static final String KEY_TREE_URI = "tree_uri";
    private static final String KEY_TREE_NAME = "tree_name";
    private final Map<Uri, Map<Uri, Uri>> scannedParents = new ConcurrentHashMap<>();

    /** 支持的音频扩展名（与桌面端 dirTree 的 MUSIC_TYPES 对齐）。 */
    private static final Set<String> AUDIO_EXT = new HashSet<>();
    static {
        AUDIO_EXT.add("mp3"); AUDIO_EXT.add("flac"); AUDIO_EXT.add("wav"); AUDIO_EXT.add("m4a");
        AUDIO_EXT.add("aac"); AUDIO_EXT.add("ogg"); AUDIO_EXT.add("opus"); AUDIO_EXT.add("wma");
        AUDIO_EXT.add("ape"); AUDIO_EXT.add("aiff"); AUDIO_EXT.add("aif"); AUDIO_EXT.add("alac");
        AUDIO_EXT.add("dsf"); AUDIO_EXT.add("mp4"); AUDIO_EXT.add("mka");
    }

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS, Activity.MODE_PRIVATE);
    }

    private static String extOf(String name) {
        if (name == null) return "";
        int dot = name.lastIndexOf('.');
        if (dot < 0 || dot == name.length() - 1) return "";
        return name.substring(dot + 1).toLowerCase(Locale.ROOT);
    }

    // ---------------------------------------------------------------- 目录选择

    /**
     * 打开系统目录选择器，由**用户自己选**要扫描的文件夹。
     *
     * 刻意不设 EXTRA_INITIAL_URI：
     *   曾尝试把起始位置预设成「下载」目录，但各 ROM 差异很大 —— 实测 MIUI 上
     *   给 root URI（…/root/downloads）会被忽略，选择器仍停在存储根目录，
     *   而 Android 11+ 禁止把根目录作为选择目标（按钮置灰、提示"无法使用此文件夹"），
     *   用户就会以为"下载目录选不了"。
     *   交给用户自己点进目标文件夹（如「下载」），再点「使用此文件夹」，行为最可预期。
     *
     * 授权会持久化（takePersistableUriPermission），之后扫描只读这一个 tree，
     * 不会去碰用户没授权的目录。
     */
    @PluginMethod
    public void pickFolder(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
                | Intent.FLAG_GRANT_PREFIX_URI_PERMISSION);
        startActivityForResult(call, intent, "pickFolderResult");
    }

    @ActivityCallback
    private void pickFolderResult(PluginCall call, androidx.activity.result.ActivityResult result) {
        if (call == null) return;
        if (result == null || result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            call.reject("cancelled");
            return;
        }
        Uri treeUri = result.getData().getData();
        if (treeUri == null) {
            call.reject("no-uri");
            return;
        }

        boolean download = "download".equals(call.getString("type"));
        int flags = result.getData().getFlags() & (Intent.FLAG_GRANT_READ_URI_PERMISSION
                | (download ? Intent.FLAG_GRANT_WRITE_URI_PERMISSION : 0));
        String name;
        try {
            getContext().getContentResolver().takePersistableUriPermission(treeUri, flags);
            name = MusicDocuments.requireDirectory(getContext().getContentResolver(), treeUri, download);
        } catch (Exception error) {
            call.reject("folder-unavailable", error);
            return;
        }
        // Keep the last picker result for getFolder callers. Scan and download use their own settings.
        prefs().edit().putString(KEY_TREE_URI, treeUri.toString()).putString(KEY_TREE_NAME, name).apply();

        JSObject ret = new JSObject();
        ret.put("uri", treeUri.toString());
        ret.put("name", name);
        call.resolve(ret);
    }

    @PluginMethod
    public void getGrantedFolders(PluginCall call) {
        JSArray folders = new JSArray();
        for (UriPermission grant : getContext().getContentResolver().getPersistedUriPermissions()) {
            Uri tree = grant.getUri();
            if (!grant.isReadPermission() || !DocumentsContract.isTreeUri(tree)) continue;
            try {
                JSObject folder = new JSObject();
                folder.put("uri", tree.toString());
                folder.put("name", MusicDocuments.displayName(getContext().getContentResolver(), MusicDocuments.root(tree)));
                folder.put("legacyName", displayNameOf(tree));
                folders.put(folder);
            } catch (Exception error) {
                Log.w("LocalMusic", "Cannot resolve previously granted directory " + tree, error);
            }
        }
        JSObject result = new JSObject();
        result.put("folders", folders);
        call.resolve(result);
    }

    @PluginMethod
    public void getFolder(PluginCall call) {
        String uri = prefs().getString(KEY_TREE_URI, null);
        if (uri == null || !hasPersistedPermission(uri)) {
            call.resolve(new JSObject());   // 空对象 = 尚未设置
            return;
        }
        JSObject ret = new JSObject();
        ret.put("uri", uri);
        ret.put("name", prefs().getString(KEY_TREE_NAME, ""));
        call.resolve(ret);
    }

    @PluginMethod
    public void clearFolder(PluginCall call) {
        prefs().edit().remove(KEY_TREE_URI).remove(KEY_TREE_NAME).apply();
        call.resolve();
    }

    /**
     * 读取本地音频的内嵌封面，返回 data URL（前端直接塞给 img）。
     *
     * 与桌面端 Electron 的 getLocalMusicImage 对应。桌面端从文件系统读，
     * 安卓这边媒体是 content://，WebView 读不了，统一在这里转成 data URL。
     * 没带封面就返回空串，前端会走它自己的占位逻辑。
     */
    @PluginMethod
    public void getMusicImage(PluginCall call) {
        final String raw = call.getString("uri", null);
        if (raw == null || raw.isEmpty()) {
            JSObject empty = new JSObject();
            empty.put("dataUrl", "");
            call.resolve(empty);
            return;
        }
        new Thread(() -> {
            MediaMetadataRetriever mmr = new MediaMetadataRetriever();
            final Uri mediaUri = Uri.parse(raw);
            String dataUrl = null;
            try {
                mmr.setDataSource(getContext(), mediaUri);
                byte[] pic = mmr.getEmbeddedPicture();
                if (pic != null && pic.length > 0) {
                    Bitmap bmp = BitmapFactory.decodeByteArray(pic, 0, pic.length);
                    if (bmp != null) {
                        ByteArrayOutputStream bos = new ByteArrayOutputStream();
                        bmp.compress(Bitmap.CompressFormat.JPEG, 85, bos);
                        bmp.recycle();
                        dataUrl = "data:image/jpeg;base64," + Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP);
                    }
                }
            } catch (RuntimeException error) {
                Log.d("LocalMusic", "Could not read embedded cover", error);
            } finally {
                try { mmr.release(); } catch (Exception ignored) { }
            }
            try {
                if (dataUrl == null) dataUrl = readSidecarCover(mediaUri);
                JSObject ret = new JSObject();
                ret.put("dataUrl", dataUrl == null ? "" : dataUrl);
                call.resolve(ret);
            } catch (Exception error) {
                call.reject("cover-read-failed", error);
            }
        }).start();
    }

    /**
     * 读取本地歌词，按优先级：
     *   1) 内嵌歌词（ID3 USLT / Vorbis LYRICS / MP4 ©lyr）—— 直接扫文件字节找同步歌词文本
     *   2) 同名 .lrc 侧车文件（音频所在目录里 "歌名.lrc"）
     * 都找不到返回空，前端会显示"暂无歌词"。
     *
     * 说明：MediaMetadataRetriever 没有公开的歌词字段，所以这里自己从字节里提取；
     * 提取不到再退回侧车文件，属于"有就分，没有就不显示"的约定。
     */
    @PluginMethod
    public void getMusicLyric(PluginCall call) {
        final String raw = call.getString("uri", null);
        if (raw == null || raw.isEmpty()) {
            JSObject empty = new JSObject();
            empty.put("lyric", "");
            call.resolve(empty);
            return;
        }
        new Thread(() -> {
            JSObject ret = new JSObject();
            ret.put("lyric", "");
            try {
                Uri uri = Uri.parse(raw);
                String embedded = readEmbeddedLyric(uri);
                if (embedded != null && !embedded.isEmpty()) {
                    ret.put("lyric", embedded);
                    ret.put("source", "embedded");
                    call.resolve(ret);
                    return;
                }
                String sidecar = readSidecarLyric(uri);
                if (sidecar != null && !sidecar.isEmpty()) {
                    ret.put("lyric", sidecar);
                    ret.put("source", "sidecar");
                    call.resolve(ret);
                    return;
                }
                call.resolve(ret);
            } catch (Throwable ignored) {
                call.resolve(ret);
            }
        }).start();
    }

    /** 从音频文件字节里找内嵌歌词（尽量少读：先看前 256KB，再补尾部）。 */
    private String readEmbeddedLyric(Uri uri) {
        try {
            android.content.ContentResolver resolver = getContext().getContentResolver();
            try (InputStream in = resolver.openInputStream(uri)) {
                if (in == null) return null;
                byte[] head = new byte[256 * 1024];
                int read = 0;
                while (read < head.length) {
                    int n = in.read(head, read, head.length - read);
                    if (n <= 0) break;
                    read += n;
                }
                String text = new String(head, 0, read, "ISO-8859-1");
                // ID3v2 的 USLT 帧 / Vorbis 的 LYRICS 字段 / MP4 的 ©lyr
                String[] markers = { "USLT", "LYRICS=", "UNSYNCEDLYRICS", "\u00a9lyr" };
                for (String marker : markers) {
                    int idx = text.indexOf(marker);
                    if (idx < 0) continue;
                    String candidate = extractLyricText(text.substring(idx, Math.min(text.length(), idx + 20000)));
                    if (candidate != null && candidate.contains("[")) return candidate;
                }
            }
        } catch (Throwable ignored) { }
        return null;
    }

    /** 从帧数据里截出可用的 LRC 文本（出现 [mm:ss 之后的部分）。 */
    private String extractLyricText(String chunk) {
        int start = chunk.indexOf('[');
        if (start < 0) return null;
        StringBuilder sb = new StringBuilder();
        for (int i = start; i < chunk.length(); i++) {
            char c = chunk.charAt(i);
            if (c == 0) break;
            // 过滤控制字符，保留换行
            if (c == '\n' || c == '\r' || (c >= 32 && c != 127)) sb.append(c);
            if (sb.length() > 12000) break;
        }
        String result = sb.toString().trim();
        return result.isEmpty() ? null : result;
    }

    private String readSidecarCover(Uri audio) throws IOException {
        File cover = MusicDocuments.coverFile(getContext(), MusicDocuments.assetKey(getContext(), audio));
        if (!cover.isFile()) {
            String alternate = MusicDocuments.alternateAssetKey(getContext(), audio);
            if (alternate != null) cover = MusicDocuments.coverFile(getContext(), alternate);
        }
        byte[] data;
        if (cover.isFile()) {
            data = new AtomicFile(cover).readFully();
        } else if ((cover = legacyCover(audio)) != null) {
            try (InputStream in = new FileInputStream(cover)) {
                data = readBytes(in);
            }
        } else {
            Uri sibling = findSidecar(audio, ".jpg", ".jpeg", ".png", ".webp");
            if (sibling == null) return null;
            data = readBytesFromUri(sibling);
        }
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(data, 0, data.length, options);
        if (options.outMimeType == null) return null;
        return "data:" + options.outMimeType + ";base64," + Base64.encodeToString(data, Base64.NO_WRAP);
    }

    // Earlier APKs stored <relative path>/<stem>.jpg on primary storage, without a document key.
    private File legacyCover(Uri audio) throws IOException {
        String path;
        if ("com.android.externalstorage.documents".equals(audio.getAuthority())) {
            String id = DocumentsContract.getDocumentId(audio);
            if (!id.startsWith("primary:")) return null;
            path = id.substring("primary:".length());
        } else if (MediaStore.AUTHORITY.equals(audio.getAuthority())) {
            String[] columns = { MediaStore.MediaColumns.VOLUME_NAME, MediaStore.MediaColumns.RELATIVE_PATH,
                    OpenableColumns.DISPLAY_NAME };
            try (Cursor row = getContext().getContentResolver().query(audio, columns, null, null, null)) {
                if (row == null || !row.moveToFirst() || !MediaStore.VOLUME_EXTERNAL_PRIMARY.equals(row.getString(0))) return null;
                path = row.getString(1) + row.getString(2);
            }
        } else {
            return null;
        }
        File base = getContext().getExternalFilesDir("covers");
        if (base == null) base = new File(getContext().getFilesDir(), "covers");
        int dot = path.lastIndexOf('.');
        if (dot <= path.lastIndexOf('/')) return null;
        File file = new File(base, path.substring(0, dot) + ".jpg").getCanonicalFile();
        return file.getPath().startsWith(base.getCanonicalPath() + File.separator) && file.isFile() ? file : null;
    }

    private String readSidecarLyric(Uri audio) throws IOException {
        SharedPreferences lyrics = getContext().getSharedPreferences("download_lyrics", Activity.MODE_PRIVATE);
        String saved = lyrics.getString(MusicDocuments.assetKey(getContext(), audio), null);
        if (saved == null) {
            String alternate = MusicDocuments.alternateAssetKey(getContext(), audio);
            if (alternate != null) saved = lyrics.getString(alternate, null);
        }
        if (saved != null) {
            try {
                return new String(readBytesFromUri(Uri.parse(saved)), StandardCharsets.UTF_8);
            } catch (java.io.FileNotFoundException | SecurityException error) {
                Log.d("LocalMusic", "Saved lyric URI is no longer accessible", error);
            }
        }
        Uri sibling = findSidecar(audio, ".lrc");
        return sibling == null ? null : new String(readBytesFromUri(sibling), StandardCharsets.UTF_8);
    }

    private byte[] readBytesFromUri(Uri uri) throws IOException {
        try (InputStream in = getContext().getContentResolver().openInputStream(uri)) {
            if (in == null) throw new IOException("Could not open " + uri);
            return readBytes(in);
        }
    }

    private byte[] readBytes(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[16 * 1024];
        int len;
        while ((len = in.read(buffer)) != -1) out.write(buffer, 0, len);
        return out.toByteArray();
    }

    private Uri findSidecar(Uri audio, String... extensions) throws IOException {
        ContentResolver resolver = getContext().getContentResolver();
        String name = MusicDocuments.displayName(resolver, audio);
        int dot = name.lastIndexOf('.');
        String base = dot > 0 ? name.substring(0, dot) : name;
        if (MediaStore.AUTHORITY.equals(audio.getAuthority())) {
            String[] columns = { MediaStore.MediaColumns.RELATIVE_PATH, MediaStore.MediaColumns.VOLUME_NAME };
            try (Cursor row = resolver.query(audio, columns, null, null, null)) {
                if (row == null || !row.moveToFirst()) return null;
                Uri files = MediaStore.Files.getContentUri(row.getString(1));
                String where = MediaStore.MediaColumns.RELATIVE_PATH + "=? AND "
                        + MediaStore.MediaColumns.DISPLAY_NAME + "=? COLLATE NOCASE";
                for (String ext : extensions) {
                    try (Cursor matches = resolver.query(files, new String[]{ MediaStore.MediaColumns._ID },
                            where, new String[]{ row.getString(0), base + ext }, null)) {
                        if (matches != null && matches.moveToFirst()) return ContentUris.withAppendedId(files, matches.getLong(0));
                    }
                }
            }
            return null;
        }

        // A document ID is opaque. Use the parent recorded by the scan, or locate it under the grant on cold playback.
        Uri tree = DocumentsContract.buildTreeDocumentUri(audio.getAuthority(), DocumentsContract.getTreeDocumentId(audio));
        Map<Uri, Uri> parents = scannedParents.get(tree);
        Uri knownParent = parents == null ? null : parents.get(audio);
        ArrayDeque<Uri> directories = new ArrayDeque<>();
        directories.add(knownParent == null ? MusicDocuments.root(tree) : knownParent);
        Set<Uri> visited = new HashSet<>();
        while (!directories.isEmpty()) {
            Uri dir = directories.removeFirst();
            if (!visited.add(dir)) continue;
            Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, DocumentsContract.getDocumentId(dir));
            boolean containsAudio = false;
            Uri found = null;
            int best = extensions.length;
            String[] columns = { Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE };
            try (Cursor rows = resolver.query(children, columns, null, null, null)) {
                if (rows == null) throw new IOException("Could not list " + dir);
                while (rows.moveToNext()) {
                    Uri child = DocumentsContract.buildDocumentUriUsingTree(tree, rows.getString(0));
                    if (Document.MIME_TYPE_DIR.equals(rows.getString(2))) {
                        if (knownParent == null) directories.addLast(child);
                    } else if (audio.equals(child)) {
                        containsAudio = true;
                    } else {
                        for (int i = 0; i < best; i++) {
                            if ((base + extensions[i]).equalsIgnoreCase(rows.getString(1))) {
                                found = child;
                                best = i;
                                break;
                            }
                        }
                    }
                }
            }
            if (containsAudio) return found;
        }
        return null;
    }

    /**
     * 把本地音频读成 base64 交给前端。
     *
     * 为什么需要：安卓上媒体是 content:// URI，WebView 里的 &lt;audio&gt;/Howler 读不了它，
     * 于是本地歌曲点了不出声。曾尝试用 WebViewClient.shouldInterceptRequest 做 HTTP 代理，
     * 实测**根本不被调用**（媒体请求会绕过 WebViewClient），所以改成这条确定可行的路：
     * 原生读出字节 → 前端转成 blob URL → 交给播放器（blob 支持 Range，能拖动进度）。
     */
    @PluginMethod
    public void readAudioBase64(PluginCall call) {
        final String raw = call.getString("uri", null);
        if (raw == null || raw.isEmpty()) {
            call.reject("no-uri");
            return;
        }
        new Thread(() -> {
            InputStream in = null;
            try {
                Uri uri = Uri.parse(raw);
                android.content.ContentResolver resolver = getContext().getContentResolver();
                in = resolver.openInputStream(uri);
                if (in == null) { call.reject("cannot-open"); return; }

                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                byte[] buffer = new byte[64 * 1024];
                int len;
                while ((len = in.read(buffer)) > 0) bos.write(buffer, 0, len);
                byte[] bytes = bos.toByteArray();

                String mime = resolver.getType(uri);
                if (mime == null || mime.isEmpty()) mime = "audio/mpeg";

                JSObject ret = new JSObject();
                ret.put("mime", mime);
                ret.put("size", bytes.length);
                ret.put("base64", Base64.encodeToString(bytes, Base64.NO_WRAP));
                call.resolve(ret);
            } catch (Throwable error) {
                call.reject("read-failed: " + error.getMessage());
            } finally {
                if (in != null) { try { in.close(); } catch (Throwable ignored) { } }
            }
        }).start();
    }

    private boolean hasPersistedPermission(String uriString) {
        try {
            Uri uri = Uri.parse(uriString);
            for (UriPermission p : getContext().getContentResolver().getPersistedUriPermissions()) {
                if (p.getUri().equals(uri) && p.isReadPermission()) return true;
            }
        } catch (Throwable ignored) { }
        return false;
    }

    @PluginMethod
    public void scan(PluginCall call) {
        final String type = call.getString("type", "local");
        final JSArray folders = call.getArray("folders", new JSArray());
        new Thread(() -> {
            try {
                JSObject ret = new JSObject();
                ret.put("type", type);
                if (folders.length() == 0) {
                    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
                        call.reject("no-folder");
                        return;
                    }
                    JSObject metadata = scanViaMediaStore(type);
                    ret.put("metadata", metadata);
                    ret.put("count", metadata.getInteger("count", 0));
                } else {
                    int count = 0;
                    JSArray roots = new JSArray();
                    JSArray unavailable = new JSArray();
                    Set<String> seen = new HashSet<>();
                    for (int i = 0; i < folders.length(); i++) {
                        Uri tree = Uri.parse(folders.getString(i));
                        try {
                            String name = MusicDocuments.requireDirectory(getContext().getContentResolver(), tree, false);
                            JSArray children = new JSArray();
                            Map<Uri, Uri> parents = new HashMap<>();
                            Set<String> scanned = new HashSet<>();
                            int[] rootCount = {0};
                            walk(tree, MusicDocuments.root(tree), children, rootCount, 0, seen, scanned, parents);
                            seen.addAll(scanned);
                            count += rootCount[0];
                            scannedParents.put(tree, parents);
                            roots.put(folderNode(name, tree.toString(), children));
                        } catch (Exception error) {
                            Log.w("LocalMusic", "Cannot scan " + tree, error);
                            unavailable.put(tree.toString());
                        }
                    }
                    if (roots.length() == 0) {
                        call.reject("folder-unavailable");
                        return;
                    }
                    ret.put("metadata", roots.length() == 1 ? roots.getJSONObject(0)
                            : folderNode("本地音乐", "local:/", roots));
                    ret.put("count", count);
                    ret.put("unavailable", unavailable);
                }
                call.resolve(ret);
            } catch (Exception error) {
                call.reject("scan-failed", error);
            }
        }).start();
    }

    private JSObject folderNode(String name, String uri, JSArray children) {
        JSObject node = new JSObject();
        node.put("id", UUID.randomUUID().toString());
        node.put("name", name);
        node.put("dirPath", uri);
        node.put("type", "folder");
        node.put("children", children);
        return node;
    }

    /**
     * 递归遍历一层子项。
     *
     * @param depth 层级上限保护，避免异常的自引用目录导致无限递归
     */
    private void walk(Uri treeUri, Uri parent, JSArray out, int[] counter, int depth,
                      Set<String> seen, Set<String> scanned, Map<Uri, Uri> parents) throws IOException {
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, DocumentsContract.getDocumentId(parent));
        if (depth > 24) return;

        Cursor cursor = null;
        try {
            cursor = getContext().getContentResolver().query(childrenUri, new String[] {
                    DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                    DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                    DocumentsContract.Document.COLUMN_MIME_TYPE,
                    DocumentsContract.Document.COLUMN_LAST_MODIFIED,
            }, null, null, null);
            if (cursor == null) throw new IOException("Unable to list " + parent);

            while (cursor.moveToNext()) {
                String docId = cursor.getString(0);
                String name = cursor.getString(1);
                String mime = cursor.getString(2);
                long modified = cursor.isNull(3) ? 0L : cursor.getLong(3);
                if (name == null) continue;

                Uri docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);

                if (DocumentsContract.Document.MIME_TYPE_DIR.equals(mime)) {
                    JSObject folderNode = new JSObject();
                    folderNode.put("id", UUID.randomUUID().toString());
                    folderNode.put("name", name);
                    folderNode.put("dirPath", docUri.toString());
                    folderNode.put("type", "folder");
                    JSArray childArray = new JSArray();
                    folderNode.put("children", childArray);
                    out.put(folderNode);

                    walk(treeUri, docUri, childArray, counter, depth + 1, seen, scanned, parents);
                    continue;
                }

                if (!AUDIO_EXT.contains(extOf(name))) continue;

                parents.put(docUri, parent);
                String key = treeUri.getAuthority() + ":" + docId;
                if (seen.contains(key) || !scanned.add(key)) continue;
                JSObject node = buildSafMusicNode(docUri, name, modified);
                if (node != null) {
                    out.put(node);
                    counter[0]++;
                }
            }
        } finally {
            if (cursor != null) { try { cursor.close(); } catch (Throwable ignored) { } }
        }
    }

    /** 单个音频 → 与桌面端 dirTree.createMusicFileNode 相同的节点结构。 */
    private JSObject buildMusicNode(Uri docUri, String fileName, long modified) {
        String uriString = docUri.toString();

        JSObject node = new JSObject();
        node.put("id", UUID.randomUUID().toString());
        node.put("name", fileName);
        node.put("dirPath", uriString);
        node.put("modifiedTime", modified);

        String ext = extOf(fileName);
        String baseName = ext.isEmpty() ? fileName : fileName.substring(0, fileName.length() - ext.length() - 1);

        String title = baseName, artist = "", album = "";
        long durationMs = 0;
        String cover = null;

        MediaMetadataRetriever mmr = new MediaMetadataRetriever();
        try {
            mmr.setDataSource(getContext(), docUri);
            String t = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_TITLE);
            String a = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ARTIST);
            String al = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ALBUM);
            String d = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION);
            if (t != null && !t.trim().isEmpty()) title = t.trim();
            if (a != null) artist = a.trim();
            if (al != null) album = al.trim();
            if (d != null) {
                try { durationMs = Long.parseLong(d.trim()); } catch (Throwable ignored) { }
            }

            // 内嵌封面 → data URL（WebView 读不了 content:// 图片，必须转成内联数据）
            try {
                byte[] pic = mmr.getEmbeddedPicture();
                if (pic != null && pic.length > 0) {
                    Bitmap bmp = BitmapFactory.decodeByteArray(pic, 0, pic.length);
                    if (bmp != null) {
                        ByteArrayOutputStream bos = new ByteArrayOutputStream();
                        bmp.compress(Bitmap.CompressFormat.JPEG, 85, bos);
                        cover = "data:image/jpeg;base64," + Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP);
                        bmp.recycle();
                    }
                }
            } catch (Throwable ignored) { }
        } catch (Throwable ignored) {
            // 读不出元数据就退化为文件名，与桌面端的降级行为一致
        } finally {
            try { mmr.release(); } catch (Throwable ignored) { }
        }

        return buildNode(uriString, fileName, modified, baseName, title, artist, album, durationMs, ext, cover);
    }

    /** 组装节点（SAF 与 MediaStore 两条扫描路径共用）。 */
    private JSObject buildNode(String uriString, String fileName, long modified, String baseName,
                               String title, String artist, String album, long durationMs,
                               String ext, String cover) {
        JSObject node = new JSObject();
        node.put("id", UUID.randomUUID().toString());
        node.put("name", fileName);
        node.put("dirPath", uriString);
        node.put("modifiedTime", modified);
        // 歌曲节点也必须带 children（空数组）。
        // 前端的列表项会读 item.children.length 判断"是否是文件夹 / 是否可展开"，
        // 缺了这个字段会抛 TypeError，被 Vue 静默吞掉，页面就变成一片空白。
        node.put("children", new JSArray());

        JSObject common = new JSObject();
        common.put("localTitle", baseName);
        common.put("fileUrl", uriString);
        common.put("title", title);
        JSArray artists = new JSArray();
        if (artist != null && !artist.isEmpty()) {
            for (String one : artist.split("[/、,，]")) {
                String v = one.trim();
                if (!v.isEmpty()) artists.put(v);
            }
        }
        common.put("artists", artists);
        common.put("album", album == null ? "" : album);
        common.put("albumartist", "");
        common.put("date", "");
        common.put("genre", "");
        common.put("year", "");
        if (cover != null) common.put("cover", cover);

        JSObject format = new JSObject();
        format.put("bitrate", 0);
        format.put("bitsPerSample", 0);
        format.put("container", ext);
        format.put("duration", durationMs > 0 ? durationMs / 1000.0 : 0);
        format.put("sampleRate", 0);

        node.put("common", common);
        node.put("format", format);
        return node;
    }

    // ---------------------------------------------------------------- MediaStore 扫描

    /**
     * 通过系统媒体库扫描音频。
     *
     * 用 MediaStore 的好处：
     *   · 不需要任何目录授权，系统已索引公共目录（Download / Music 等）
     *   · 下载（也是写 MediaStore）与扫描天然是同一份数据，不会再出现"下载了却扫不到"
     *   · 元数据由系统索引提供，读取成本低于逐个 setDataSource
     *
     * 按 RELATIVE_PATH 还原出文件夹层级，保持与桌面端 dirTree 相同的树形状，
     * 前端的文件夹分类逻辑不用改。
     */

    private JSObject scanViaMediaStore(String type) throws Exception {
        boolean downloaded = "downloaded".equals(type);
        Uri collection = downloaded ? MediaStore.Audio.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
                : MediaStore.Audio.Media.EXTERNAL_CONTENT_URI;
        String[] projection = new String[] {
                android.provider.MediaStore.Audio.Media._ID,
                android.provider.MediaStore.Audio.Media.DISPLAY_NAME,
                android.provider.MediaStore.Audio.Media.TITLE,
                android.provider.MediaStore.Audio.Media.ARTIST,
                android.provider.MediaStore.Audio.Media.ALBUM,
                android.provider.MediaStore.Audio.Media.DURATION,
                android.provider.MediaStore.Audio.Media.RELATIVE_PATH,
                android.provider.MediaStore.Audio.Media.DATE_MODIFIED,
                android.provider.MediaStore.Audio.Media.IS_MUSIC,
        };
        // 未选择 SAF 目录时，下载列表只显示公共 Download 下的音频。
        String downloadedDir = android.os.Environment.DIRECTORY_DOWNLOADS;
        String selection = downloaded ? MediaStore.MediaColumns.RELATIVE_PATH + " LIKE ?"
                : MediaStore.Audio.Media.IS_MUSIC + " != 0";
        String[] args = downloaded ? new String[] { downloadedDir + "/%" } : null;

        // 根节点 + 目录索引（按相对路径建树）
        JSObject rootNode = new JSObject();
        rootNode.put("id", UUID.randomUUID().toString());
        String rootName = "downloaded".equals(type) ? downloadedDir : "本地音乐";
        rootNode.put("name", rootName);
        rootNode.put("dirPath", "mediastore:/");
        rootNode.put("type", "folder");
        JSArray rootChildren = new JSArray();
        rootNode.put("children", rootChildren);

        java.util.Map<String, JSArray> dirChildren = new java.util.HashMap<>();
        java.util.Map<String, JSObject> dirNodes = new java.util.HashMap<>();
        dirChildren.put("", rootChildren);

        int count = 0;
        Cursor cursor = null;
        try {
            cursor = getContext().getContentResolver().query(collection, projection, selection, args, null);
            if (cursor == null) throw new IllegalStateException("mediaStoreQueryNull");

            int idxId = cursor.getColumnIndex(android.provider.MediaStore.Audio.Media._ID);
            int idxName = cursor.getColumnIndex(android.provider.MediaStore.Audio.Media.DISPLAY_NAME);
            int idxTitle = cursor.getColumnIndex(android.provider.MediaStore.Audio.Media.TITLE);
            int idxArtist = cursor.getColumnIndex(android.provider.MediaStore.Audio.Media.ARTIST);
            int idxAlbum = cursor.getColumnIndex(android.provider.MediaStore.Audio.Media.ALBUM);
            int idxDur = cursor.getColumnIndex(android.provider.MediaStore.Audio.Media.DURATION);
            int idxPath = cursor.getColumnIndex(android.provider.MediaStore.Audio.Media.RELATIVE_PATH);
            int idxMod = cursor.getColumnIndex(android.provider.MediaStore.Audio.Media.DATE_MODIFIED);

            while (cursor.moveToNext()) {
                String fileName = idxName >= 0 ? cursor.getString(idxName) : null;
                if (fileName == null || !AUDIO_EXT.contains(extOf(fileName))) continue;

                long id = idxId >= 0 ? cursor.getLong(idxId) : 0;
                Uri fileUri = android.content.ContentUris.withAppendedId(collection, id);
                String relPath = idxPath >= 0 && !cursor.isNull(idxPath) ? cursor.getString(idxPath) : "";
                // 下载管理的根节点名就是「下载」目录时，不要再为它套一层同名文件夹，
                // 否则会显示成 Download > Download > 歌曲。
                if (downloaded && relPath.startsWith(downloadedDir + "/")) {
                    relPath = relPath.substring(downloadedDir.length() + 1);
                }
                long modified = idxMod >= 0 && !cursor.isNull(idxMod) ? cursor.getLong(idxMod) * 1000L : 0L;

                String title = idxTitle >= 0 && !cursor.isNull(idxTitle) ? cursor.getString(idxTitle) : null;
                String artist = idxArtist >= 0 && !cursor.isNull(idxArtist) ? cursor.getString(idxArtist) : "";
                String album = idxAlbum >= 0 && !cursor.isNull(idxAlbum) ? cursor.getString(idxAlbum) : "";
                long duration = idxDur >= 0 && !cursor.isNull(idxDur) ? cursor.getLong(idxDur) : 0L;

                // 系统索引里 ARTIST 可能是 "<unknown>"，这种情况交给前端按文件名显示
                if (artist != null && artist.contains("<unknown>")) artist = "";

                String ext = extOf(fileName);
                String baseName = ext.isEmpty() ? fileName : fileName.substring(0, fileName.length() - ext.length() - 1);
                String displayTitle = (title == null || title.trim().isEmpty()) ? baseName : title.trim();

                // 找到该文件所属目录的子节点数组，必要时逐级创建文件夹节点
                JSArray bucket = ensureDirChain(relPath, rootChildren, dirNodes, dirChildren);

                JSObject node = buildNode(fileUri.toString(), fileName, modified, baseName,
                        displayTitle, artist, album, duration, ext, null);
                bucket.put(node);
                count++;
            }
        } finally {
            if (cursor != null) { try { cursor.close(); } catch (Throwable ignored) { } }
        }

        JSObject metadata = new JSObject();
        metadata.put("id", UUID.randomUUID().toString());
        metadata.put("name", rootName);
        metadata.put("dirPath", "mediastore:/");
        metadata.put("type", "folder");
        metadata.put("children", rootChildren);
        metadata.put("count", count);
        return metadata;
    }

    /** 按 "Download/Sub/" 这样的相对路径逐级建立文件夹节点，返回该层应放入的数组。 */
    private JSArray ensureDirChain(String relativePath, JSArray rootChildren,
                                    java.util.Map<String, JSObject> dirNodes,
                                    java.util.Map<String, JSArray> dirChildren) {
        if (relativePath == null || relativePath.isEmpty()) return rootChildren;

        String normalized = relativePath.replace('\\', '/');
        while (normalized.startsWith("/")) normalized = normalized.substring(1);
        while (normalized.endsWith("/")) normalized = normalized.substring(0, normalized.length() - 1);
        if (normalized.isEmpty()) return rootChildren;

        String[] parts = normalized.split("/");
        StringBuilder accumulated = new StringBuilder();
        JSArray bucket = rootChildren;

        for (String part : parts) {
            if (part.isEmpty()) continue;
            if (accumulated.length() > 0) accumulated.append('/');
            accumulated.append(part);
            String key = accumulated.toString();

            JSObject dirNode = dirNodes.get(key);
            if (dirNode == null) {
                dirNode = new JSObject();
                dirNode.put("id", UUID.randomUUID().toString());
                dirNode.put("name", part);
                dirNode.put("dirPath", "mediastore:/" + key);
                dirNode.put("type", "folder");
                JSArray childArray = new JSArray();
                dirNode.put("children", childArray);
                bucket.put(dirNode);
                dirNodes.put(key, dirNode);
                dirChildren.put(key, childArray);
            }
            bucket = dirChildren.get(key);
        }
        return bucket;
    }

    /** 单个音频 → 与桌面端 dirTree.createMusicFileNode 相同的节点结构（SAF 路径）。 */
    private JSObject buildSafMusicNode(Uri docUri, String fileName, long modified) {
        String uriString = docUri.toString();
        String ext = extOf(fileName);
        String baseName = ext.isEmpty() ? fileName : fileName.substring(0, fileName.length() - ext.length() - 1);

        String title = baseName, artist = "", album = "";
        long durationMs = 0;

        MediaMetadataRetriever mmr = new MediaMetadataRetriever();
        try {
            mmr.setDataSource(getContext(), docUri);
            String t = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_TITLE);
            String a = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ARTIST);
            String al = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ALBUM);
            String d = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION);
            if (t != null && !t.trim().isEmpty()) title = t.trim();
            if (a != null) artist = a.trim();
            if (al != null) album = al.trim();
            if (d != null) {
                try { durationMs = Long.parseLong(d.trim()); } catch (Throwable ignored) { }
            }

        } catch (Throwable ignored) {
            // 读不出元数据就退化为文件名，与桌面端的降级行为一致
        } finally {
            try { mmr.release(); } catch (Throwable ignored) { }
        }

        return buildNode(uriString, fileName, modified, baseName, title, artist, album, durationMs, ext, null);
    }

    /** 取 SAF 目录的显示名（用 docId 的路径段，拿不到就退回常见目录名）。 */
    private String displayNameOf(Uri uri) {
        try {
            String docId = DocumentsContract.getTreeDocumentId(uri);
            if (docId != null) {
                int colon = docId.indexOf(':');
                if (colon >= 0 && colon < docId.length() - 1) return docId.substring(colon + 1);
                if (colon >= 0) return docId.substring(0, colon);
            }
        } catch (Throwable ignored) { }
        try {
            Cursor cursor = getContext().getContentResolver()
                    .query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null);
            if (cursor != null) {
                try {
                    if (cursor.moveToFirst()) {
                        String name = cursor.getString(0);
                        if (name != null && !name.isEmpty()) return name;
                    }
                } finally { cursor.close(); }
            }
        } catch (Throwable ignored) { }
        String s = uri.toString();
        if (s.contains("downloads")) return "Download";
        return "本地音乐";
    }
}
