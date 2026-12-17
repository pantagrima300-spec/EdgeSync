package app.edgesync.mobile;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.net.URLDecoder;
import org.junit.Test;

public class ShareLinkTest {

    private static String decode(String s) throws Exception {
        return URLDecoder.decode(s, "UTF-8");
    }

    @Test
    public void nothingToShareMeansNoLink() {
        assertNull(ShareLink.path(null, null));
        assertNull(ShareLink.path("", "   "));
        assertNull(ShareLink.path("\n\t", null));
    }

    @Test
    public void usesTheSharePathTheWebAppAlreadyHandles() {
        String p = ShareLink.path("A page", "https://example.com/a");
        assertTrue(p, p.startsWith("/share-target?title="));
        assertTrue(p, p.contains("&text="));
    }

    @Test
    public void specialCharactersCannotBreakOutOfTheirParameter() throws Exception {
        String evil = "x&title=injected#frag?a=b/../..\"'<script>";
        String p = ShareLink.path("T", evil);
        // Exactly two parameters, whatever the text contains.
        assertEquals(2, p.substring(p.indexOf('?') + 1).split("&").length);
        assertFalse(p.contains("#"));
        assertFalse(p.contains("<"));
        String text = p.substring(p.indexOf("&text=") + 6);
        assertEquals(evil, decode(text));
    }

    @Test
    public void unicodeSurvivesTheRoundTrip() throws Exception {
        String p = ShareLink.path(null, "चाय खरीदें \uD83D\uDE00 café");
        assertEquals("चाय खरीदें \uD83D\uDE00 café", decode(p.substring(p.indexOf("&text=") + 6)));
    }

    @Test
    public void overlongTextIsCutNotRejected() throws Exception {
        StringBuilder b = new StringBuilder();
        for (int i = 0; i < 5000; i++) b.append('a');
        String p = ShareLink.path("t", b.toString());
        assertEquals(ShareLink.MAX_FIELD, decode(p.substring(p.indexOf("&text=") + 6)).length());
    }

    @Test
    public void aCutNeverSplitsASurrogatePair() throws Exception {
        StringBuilder b = new StringBuilder();
        for (int i = 0; i < ShareLink.MAX_FIELD - 1; i++) b.append('a');
        b.append("\uD83D\uDE00"); // the emoji straddles the limit
        String p = ShareLink.path("t", b.toString());
        String back = decode(p.substring(p.indexOf("&text=") + 6));
        assertEquals(ShareLink.MAX_FIELD - 1, back.length());
        assertFalse(back.contains("?"));
    }

    @Test
    public void whitespaceAroundTheTextIsTrimmed() throws Exception {
        String p = ShareLink.path("  hi  ", "\n note \n");
        assertEquals("hi", decode(p.substring(p.indexOf("title=") + 6, p.indexOf("&text="))));
        assertEquals("note", decode(p.substring(p.indexOf("&text=") + 6)));
    }
}
