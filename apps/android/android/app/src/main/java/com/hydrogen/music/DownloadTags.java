package com.hydrogen.music;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.io.SequenceInputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.Charset;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

import static java.nio.charset.StandardCharsets.ISO_8859_1;
import static java.nio.charset.StandardCharsets.UTF_8;
import static java.nio.charset.StandardCharsets.UTF_16;
import static java.nio.charset.StandardCharsets.UTF_16BE;

/** 只重建标签区，音频帧从缓存文件直接流入目标目录。无法识别的标签保留原文件。 */
final class DownloadTags {
    private static final int MAX_TAG_SIZE = 16 * 1024 * 1024;
    private final String title, artist, album, lyrics;
    private final byte[] picture;
    private final String mime;

    DownloadTags(String title, String artist, String album, String lyrics, byte[] picture) {
        this.title = title;
        this.artist = artist;
        this.album = album;
        this.lyrics = lyrics;
        this.picture = picture;
        this.mime = picture != null && picture.length > 4 && picture[0] == (byte) 0x89 ? "image/png" : "image/jpeg";
    }

    // 代理地址可能没有后缀，接口给的 mp3 也可能只是默认值。直接检查已经下载的文件，
    // 避免为格式识别重复请求音频，或给 FLAC、M4A 等文件写入 ID3 头。
    static String audioExtension(File audio, String declared) throws IOException {
        try (RandomAccessFile file = new RandomAccessFile(audio, "r")) {
            if (file.length() < 12) throw new IOException("Incomplete audio header");
            int first = file.readInt();
            int second = file.readInt();
            int third = file.readInt();
            if (first == 0x664c6143) return "flac"; // fLaC
            if (first == 0x52494646 && third == 0x57415645) return "wav"; // RIFF WAVE
            if (first == 0x4f676753) return "opus".equals(declared) ? "opus" : "ogg"; // OggS
            if (second == 0x66747970) return "mp4".equals(declared) ? "mp4" : "m4a"; // ftyp
            if (first == 0x3026b275 && second == 0x8e66cf11) return "wma"; // ASF
            if (first == 0x4d414320) return "ape"; // MAC
            if ((first & 0xfff60000) == 0xfff00000) return "aac"; // ADTS
            if ((first & 0xffe60000) == 0xffe20000) return "mp3"; // MPEG Layer III
            if (first >>> 8 == 0x494433 && !"aac".equals(declared)) return "mp3"; // ID3
            return declared;
        }
    }

    InputStream open(File audio, String ext) throws IOException {
        if (!"mp3".equals(ext) && !"flac".equals(ext)) return new FileInputStream(audio);
        byte[] tags;
        long start;
        long end = audio.length();
        try (RandomAccessFile file = new RandomAccessFile(audio, "r")) {
            if ("mp3".equals(ext)) {
                if (end >= 128) {
                    file.seek(end - 128);
                    if (file.read() == 'T' && file.read() == 'A' && file.read() == 'G') end -= 128;
                    file.seek(0);
                }
                tags = mp3(file);
            } else {
                tags = flac(file);
            }
            start = file.getFilePointer();
            if (start >= end) throw new IOException("Missing audio frames");
        }
        // ID3v1 位于文件末尾，仅截短本次下载的临时文件。
        if (end < audio.length()) {
            try (RandomAccessFile file = new RandomAccessFile(audio, "rw")) {
                file.setLength(end);
            }
        }
        FileInputStream frames = new FileInputStream(audio);
        frames.getChannel().position(start);
        return new SequenceInputStream(new ByteArrayInputStream(tags), frames);
    }

    private static boolean present(String value) {
        return value != null && !value.isEmpty();
    }

    private static int syncSafe(int size) {
        return ((size >>> 21) << 24) | ((size >>> 14 & 127) << 16) | ((size >>> 7 & 127) << 8) | (size & 127);
    }

    private static int decodeSize(int size) throws IOException {
        if ((size & 0x80808080) != 0) throw new IOException("Invalid ID3 size");
        return ((size >>> 24) << 21) | ((size >>> 16 & 127) << 14) | ((size >>> 8 & 127) << 7) | (size & 127);
    }

    private static void frame(DataOutputStream output, String name, byte[] payload) throws IOException {
        output.writeBytes(name);
        output.writeInt(syncSafe(payload.length));
        output.writeShort(0);
        output.write(payload);
    }

    private static void textFrame(DataOutputStream output, String name, String value) throws IOException {
        if (present(value)) frame(output, name, ("\003" + value).getBytes(UTF_8));
    }

    private boolean replaceFrame(String id, byte[] data) {
        if ("TIT2".equals(id)) return present(title);
        if ("TPE1".equals(id)) return present(artist);
        if ("TALB".equals(id)) return present(album);
        if ("APIC".equals(id) && picture != null) {
            int pos = 1;
            while (pos < data.length && data[pos] != 0) pos++;
            return pos + 1 < data.length && data[pos + 1] == 3;
        }
        if ("TXXX".equals(id) && present(lyrics) && data.length > 1) {
            Charset encoding = data[0] == 1 ? UTF_16 : data[0] == 2 ? UTF_16BE : data[0] == 3 ? UTF_8 : ISO_8859_1;
            String text = new String(data, 1, Math.min(data.length - 1, 24), encoding);
            return text.regionMatches(true, 0, "LYRICS\0", 0, 7);
        }
        return false;
    }

    private byte[] mp3(RandomAccessFile file) throws IOException {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        DataOutputStream out = new DataOutputStream(bytes);
        out.writeBytes("ID3\004\0\0");
        out.writeInt(0);
        // Android 的 MediaMetadataRetriever 取第一张 APIC，正封面要排在保留的背面图片之前。
        if (picture != null) {
            byte[] prefix = ("\0" + mime + "\0\003\0").getBytes(ISO_8859_1);
            out.writeBytes("APIC");
            out.writeInt(syncSafe(prefix.length + picture.length));
            out.writeShort(0);
            out.write(prefix);
            out.write(picture);
        }
        if (file.read() == 'I' && file.read() == 'D' && file.read() == '3') {
            int version = file.readUnsignedByte();
            file.readUnsignedByte();
            int flags = file.readUnsignedByte();
            int size = decodeSize(file.readInt());
            if ((version != 3 && version != 4) || flags != 0 || size > MAX_TAG_SIZE || size + 10 >= file.length()) {
                throw new IOException("Unsupported ID3 header");
            }
            long end = 10L + size;
            while (end - file.getFilePointer() >= 10) {
                byte[] name = new byte[4];
                file.readFully(name);
                if (name[0] == 0) break;
                String id = new String(name, ISO_8859_1);
                int length = version == 4 ? decodeSize(file.readInt()) : file.readInt();
                int frameFlags = file.readUnsignedShort();
                if (length < 0 || length > end - file.getFilePointer() || frameFlags != 0) {
                    throw new IOException("Unsupported ID3 frame");
                }
                byte[] payload = new byte[length];
                file.readFully(payload);
                if (!replaceFrame(id, payload)) frame(out, id, payload);
            }
            file.seek(end);
        } else {
            file.seek(0);
        }
        textFrame(out, "TIT2", title);
        textFrame(out, "TPE1", artist);
        textFrame(out, "TALB", album);
        if (present(lyrics)) textFrame(out, "TXXX", "LYRICS\0" + lyrics);
        byte[] header = bytes.toByteArray();
        ByteBuffer.wrap(header).putInt(6, syncSafe(header.length - 10));
        return header;
    }

    private static byte[] readField(ByteBuffer input) throws IOException {
        if (input.remaining() < 4) throw new IOException("Missing Vorbis field");
        int size = input.getInt();
        if (size < 0 || size > input.remaining()) throw new IOException("Invalid Vorbis field");
        byte[] field = new byte[size];
        input.get(field);
        return field;
    }

    private void retainComments(byte[] block, List<byte[]> fields) throws IOException {
        ByteBuffer input = ByteBuffer.wrap(block).order(ByteOrder.LITTLE_ENDIAN);
        readField(input); // vendor
        if (input.remaining() < 4) throw new IOException("Missing Vorbis comment count");
        int count = input.getInt();
        if (count < 0 || count > input.remaining() / 4) throw new IOException("Invalid Vorbis comment count");
        for (int i = 0; i < count; i++) {
            byte[] field = readField(input);
            String prefix = new String(field, 0, Math.min(field.length, 32), UTF_8).toUpperCase(Locale.ROOT);
            if (present(title) && prefix.startsWith("TITLE=")) continue;
            if (present(artist) && (prefix.startsWith("ARTIST=") || prefix.startsWith("ARTISTS="))) continue;
            if (present(album) && prefix.startsWith("ALBUM=")) continue;
            if (present(lyrics) && prefix.startsWith("LYRICS=")) continue;
            fields.add(field);
        }
    }

    private static void blockHeader(DataOutputStream out, int type, int size) throws IOException {
        if (size > 0xffffff) throw new IOException("FLAC metadata block too large");
        out.writeInt(type << 24 | size);
    }

    private byte[] flac(RandomAccessFile file) throws IOException {
        if (file.readInt() != 0x664c6143) throw new IOException("Missing FLAC header");
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        DataOutputStream out = new DataOutputStream(bytes);
        out.writeBytes("fLaC");
        List<byte[]> fields = new ArrayList<>();
        boolean last;
        do {
            int header = file.readInt();
            last = header < 0;
            int type = header >>> 24 & 0x7f;
            int size = header & 0xffffff;
            if (file.getFilePointer() == 8 && (type != 0 || size != 34)) throw new IOException("Missing STREAMINFO");
            if (type == 6 && size < 4) throw new IOException("Invalid picture block");
            if (file.getFilePointer() + size > MAX_TAG_SIZE) throw new IOException("FLAC metadata too large");
            if (type == 1) {
                file.seek(file.getFilePointer() + size); // padding
                continue;
            }
            byte[] payload = new byte[size];
            file.readFully(payload);
            if (type == 4) {
                retainComments(payload, fields);
            } else if (type != 6 || picture == null || ByteBuffer.wrap(payload).getInt() != 3) {
                blockHeader(out, type, size);
                out.write(payload);
            }
        } while (!last);
        if (present(title)) fields.add(("TITLE=" + title).getBytes(UTF_8));
        if (present(artist)) fields.add(("ARTIST=" + artist).getBytes(UTF_8));
        if (present(album)) fields.add(("ALBUM=" + album).getBytes(UTF_8));
        if (present(lyrics)) fields.add(("LYRICS=" + lyrics).getBytes(UTF_8));
        byte[] vendor = "Hydrogen Music".getBytes(UTF_8);
        int length = 8 + vendor.length;
        for (byte[] field : fields) length += 4 + field.length;
        blockHeader(out, picture == null ? 0x84 : 4, length);
        out.writeInt(Integer.reverseBytes(vendor.length));
        out.write(vendor);
        out.writeInt(Integer.reverseBytes(fields.size()));
        for (byte[] field : fields) {
            out.writeInt(Integer.reverseBytes(field.length));
            out.write(field);
        }
        if (picture != null) {
            blockHeader(out, 0x86, 32 + mime.length() + picture.length);
            out.writeInt(3);
            out.writeInt(mime.length());
            out.writeBytes(mime);
            out.write(new byte[20]); // 空描述和未知图像参数
            out.writeInt(picture.length);
            out.write(picture);
        }
        return bytes.toByteArray();
    }
}
