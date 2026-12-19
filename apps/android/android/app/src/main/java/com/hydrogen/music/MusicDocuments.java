package com.hydrogen.music;

import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.Context;
import android.content.UriPermission;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.util.Log;
import android.provider.DocumentsContract;
import android.provider.DocumentsContract.Document;
import android.provider.MediaStore;
import android.provider.OpenableColumns;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.UUID;

final class MusicDocuments {
    private MusicDocuments() {}

    static Uri root(Uri tree) {
        return DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree));
    }

    static String requireDirectory(ContentResolver resolver, Uri tree, boolean write) throws IOException {
        if (!ContentResolver.SCHEME_CONTENT.equals(tree.getScheme()) || !DocumentsContract.isTreeUri(tree)) {
            throw new IOException("Please reselect the music directory");
        }
        for (UriPermission grant : resolver.getPersistedUriPermissions()) {
            if (!tree.equals(grant.getUri()) || !grant.isReadPermission() || (write && !grant.isWritePermission())) continue;
            String[] columns = { Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE, Document.COLUMN_FLAGS };
            try (Cursor row = resolver.query(root(tree), columns, null, null, null)) {
                if (row != null && row.moveToFirst() && Document.MIME_TYPE_DIR.equals(row.getString(1))
                        && (!write || (row.getInt(2) & Document.FLAG_DIR_SUPPORTS_CREATE) != 0)) {
                    return row.getString(0);
                }
            }
            break;
        }
        throw new IOException("Music directory is unavailable or permission was revoked");
    }

    static String displayName(ContentResolver resolver, Uri document) throws IOException {
        try (Cursor row = resolver.query(document, new String[]{ OpenableColumns.DISPLAY_NAME }, null, null, null)) {
            if (row != null && row.moveToFirst() && !row.isNull(0)) return row.getString(0);
        }
        throw new IOException("Missing display name for saved document");
    }

    // SAF tree grants can differ for one document. MediaStore Downloads and Audio expose the same row.
    static String assetKey(Context context, Uri audio) {
        String identity;
        if (!MediaStore.AUTHORITY.equals(audio.getAuthority())) {
            identity = audio.getAuthority() + ":" + DocumentsContract.getDocumentId(audio);
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            String volume = MediaStore.getVolumeName(audio);
            if (MediaStore.VOLUME_EXTERNAL.equals(volume)) {
                try (Cursor row = context.getContentResolver().query(audio,
                        new String[]{ MediaStore.MediaColumns.VOLUME_NAME }, null, null, null)) {
                    if (row != null && row.moveToFirst() && !row.isNull(0)) volume = row.getString(0);
                }
            }
            identity = "media:" + volume + ":" + ContentUris.parseId(audio);
        } else {
            identity = audio.toString();
        }
        return UUID.nameUUIDFromBytes(identity.getBytes(StandardCharsets.UTF_8)).toString();
    }

    // A public download can also be opened through a tree grant. Ask Android for its other URI.
    static String alternateAssetKey(Context context, Uri audio) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return null;
        try {
            Uri alternate;
            if (MediaStore.AUTHORITY.equals(audio.getAuthority())) {
                alternate = MediaStore.getDocumentUri(context, audio);
            } else if ("com.android.externalstorage.documents".equals(audio.getAuthority())
                    || "com.android.providers.downloads.documents".equals(audio.getAuthority())) {
                alternate = MediaStore.getMediaUri(context, audio);
            } else {
                return null;
            }
            return alternate == null ? null : assetKey(context, alternate);
        } catch (SecurityException | IllegalArgumentException error) {
            Log.d("LocalMusic", "Alternate URI unavailable for " + audio, error);
            return null;
        }
    }

    static File coverFile(Context context, String key) {
        return new File(new File(context.getFilesDir(), "download-covers"), key);
    }
}
