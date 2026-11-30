package softmax.agentblocks;

import java.security.*;
import java.security.spec.X509EncodedKeySpec;
import java.util.*;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/** Run: build.sh test  (plain main, no JUnit). Args: <base64 secret> <token minted by tools/mint-token.mjs for kid k1, ws_wren>. */
public final class TokenVerifierTest {
    static int fails = 0;
    static void check(String name, boolean ok) { System.out.println((ok ? "PASS " : "FAIL ") + name); if (!ok) fails++; }
    static String b64u(byte[] b) { return Base64.getUrlEncoder().withoutPadding().encodeToString(b); }
    static String hmac(byte[] secret, String msg) throws Exception { Mac m = Mac.getInstance("HmacSHA256"); m.init(new SecretKeySpec(secret, "HmacSHA256")); return b64u(m.doFinal(msg.getBytes())); }

    public static void main(String[] a) throws Exception {
        byte[] secret = Base64.getDecoder().decode(a[0]);
        var v = TokenVerifier.of(Map.of("k1", secret), Set.of("ws_revoked"));
        check("node-minted token verifies (cross-language)", v.verify(a[1]).ok() && v.verify(a[1]).workspace().equals("ws_wren"));
        String m = "v1.k1.ws_a.0";
        check("hmac token", v.verify(m + "." + hmac(secret, m)).ok());
        check("tampered workspace rejected", !v.verify("v1.k1.ws_b.0." + hmac(secret, m)).ok());
        check("wrong secret rejected", !v.verify(m + "." + hmac(new byte[32], m)).ok());
        String fut = "v1.k1.ws_a." + (System.currentTimeMillis() / 1000 + 3600), past = "v1.k1.ws_a.1000";
        check("unexpired token", v.verify(fut + "." + hmac(secret, fut)).ok());
        check("expired token rejected", !v.verify(past + "." + hmac(secret, past)).ok());
        String rv = "v1.k1.ws_revoked.0";
        check("revoked workspace rejected", !v.verify(rv + "." + hmac(secret, rv)).ok());
        String uk = "v1.k9.ws_a.0";
        check("unknown kid rejected", !v.verify(uk + "." + hmac(secret, uk)).ok());
        check("garbage rejected", !v.verify("hello").ok() && !v.verify("v1.k1.ws_a.0").ok() && !v.verify("v2.k1.ws_a.0.x").ok());
        KeyPairGenerator g = KeyPairGenerator.getInstance("Ed25519"); KeyPair kp = g.generateKeyPair();
        var ve = TokenVerifier.of(Map.of("e1", kp.getPublic()), Set.of());
        String em = "v1.e1.ws_e.0"; Signature sg = Signature.getInstance("Ed25519"); sg.initSign(kp.getPrivate()); sg.update(em.getBytes());
        check("ed25519 token", ve.verify(em + "." + b64u(sg.sign())).ok());
        check("ed25519 bad signature", !ve.verify(em + "." + b64u(new byte[64])).ok());
        if (a.length >= 4) { // a token minted by the platform's Python service (Ed25519): args 2 = X.509 public key b64, 3 = token
            PublicKey pub = KeyFactory.getInstance("Ed25519").generatePublic(new X509EncodedKeySpec(Base64.getDecoder().decode(a[2])));
            var vp = TokenVerifier.of(Map.of("k1", pub), Set.of());
            var r = vp.verify(a[3]);
            check("platform (python) minted ed25519 token verifies in the plugin", r.ok());
            check("... and names the workspace", r.ok() && r.workspace().equals(a[4]));
            check("... and fails when the workspace is changed", !vp.verify(a[3].replace(a[4], "99999999-2222-3333-4444-555555555555")).ok());
        }
        System.exit(fails == 0 ? 0 : 1);
    }
}
