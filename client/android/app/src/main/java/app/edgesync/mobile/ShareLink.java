package app.edgesync.mobile;

import java.io.UnsupportedEncodingException;
import java.net.URLEncoder;

/**
 * Turns what the Android share sheet hands the app into the same path the installed web app (PWA) uses as its
 * share target: /share-target?title=...&text=.... The web side (src/share/shareTarget.ts) then keeps it as a
 * pending share and adds nothing until the person taps "Add to To Do".
 *
 * Shared text is untrusted input (any app can send anything), so it is capped here and always percent-encoded; it is
 * never put into script or HTML by this code.
 */
final class ShareLink {
    static final String PATH = "/share-target";
    /** Far more than a task title (200) can hold, but bounded so a huge share cannot become a huge URL. */
    static final int MAX_FIELD = 1000;

    private ShareLink() {}

    /** The path and query to open, or null when the share has no text at all. */
    static String path(CharSequence subject, CharSequence text) {
        String title = clean(subject);
        String body = clean(text);
        if (title.isEmpty() && body.isEmpty()) return null;
        return PATH + "?title=" + encode(title) + "&text=" + encode(body);
    }

    private static String clean(CharSequence s) {
        if (s == null) return "";
        String t = s.toString().trim();
        if (t.length() > MAX_FIELD) {
            int end = MAX_FIELD;
            // Never cut a surrogate pair in half: the encoder would turn the lone half into '?'.
            if (Character.isHighSurrogate(t.charAt(end - 1))) end--;
            t = t.substring(0, end);
        }
        return t;
    }

    private static String encode(String s) {
        try {
            return URLEncoder.encode(s, "UTF-8");
        } catch (UnsupportedEncodingException e) {
            throw new IllegalStateException(e); // UTF-8 is always present
        }
    }
}
