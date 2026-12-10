package com.hydrogen.music;

import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.Context;
import android.content.UriPermission;
import android.database.Cursor;
import android.net.Uri;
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
        if (MediaStore.AUTHORITY.equals(audio.getAuthority())) {
            String volume = MediaStore.getVolumeName(audio);
            try (Cursor row = context.getContentResolver().query(audio,
                    new String[]{ MediaStore.MediaColumns.VOLUME_NAME }, null, null, null)) {
                if (row != null && row.moveToFirst() && !row.isNull(0)) volume = row.getString(0);
            }
            identity = "media:" + volume + ":" + ContentUris.parseId(audio);
        } else {
            identity = audio.getAuthority() + ":" + DocumentsContract.getDocumentId(audio);
        }
        return UUID.nameUUIDFromBytes(identity.getBytes(StandardCharsets.UTF_8)).toString();
    }

    static File coverFile(Context context, Uri audio) {
        return new File(new File(context.getFilesDir(), "download-covers"), assetKey(context, audio));
    }
}
