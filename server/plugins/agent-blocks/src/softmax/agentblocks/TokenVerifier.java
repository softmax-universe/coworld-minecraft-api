package softmax.agentblocks;

import java.nio.charset.StandardCharsets;
import java.security.*;
import java.security.spec.X509EncodedKeySpec;
import java.util.*;
import java.util.logging.Logger;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.bukkit.configuration.ConfigurationSection;
import org.bukkit.configuration.file.FileConfiguration;

/**
 * Platform-issued agent token:  v1.<kid>.<workspace>.<expiryEpochSeconds|0>.<signature>
 * The signature covers the ASCII string "v1.<kid>.<workspace>.<expiry>" and is base64url without padding.
 * Key type per kid is configured: hmac (shared secret, HMAC-SHA256) or ed25519 (platform public key, X.509 base64).
 * Rotation: add the new kid, keep the old one until its tokens expire, then delete it. Revocation: revoked-workspaces.
 */
final class TokenVerifier {
    record Result(boolean ok, String workspace, String error) {}
    private final Map<String, Object> keys = new java.util.concurrent.ConcurrentHashMap<>();   // kid -> byte[] secret | PublicKey
    private final Set<String> revoked = new HashSet<>();

    static TokenVerifier fromConfig(FileConfiguration c, Logger log) {
        TokenVerifier v = new TokenVerifier();
        ConfigurationSection s = c.getConfigurationSection("token-keys");
        if (s != null) for (String kid : s.getKeys(false)) {
            try {
                String type = s.getString(kid + ".type", "hmac");
                if (type.equals("hmac")) v.keys.put(kid, Base64.getDecoder().decode(s.getString(kid + ".secret", "")));
                else v.keys.put(kid, KeyFactory.getInstance("Ed25519").generatePublic(new X509EncodedKeySpec(Base64.getDecoder().decode(s.getString(kid + ".public", "")))));
            } catch (Exception e) { log.warning("token key " + kid + " unusable: " + e); }
        }
        v.revoked.addAll(c.getStringList("revoked-workspaces"));
        return v;
    }

    static TokenVerifier of(Map<String, Object> keys, Set<String> revoked) {
        TokenVerifier v = new TokenVerifier(); v.keys.putAll(keys); v.revoked.addAll(revoked); return v;
    }

    /** Pin a platform-published Ed25519 key (base64 X.509). Never replaces a kid that is already known. */
    boolean pin(String kid, String publicB64) throws GeneralSecurityException {
        if (!kid.matches("[A-Za-z0-9_-]{1,32}")) throw new GeneralSecurityException("bad kid");
        PublicKey k = KeyFactory.getInstance("Ed25519").generatePublic(new X509EncodedKeySpec(Base64.getDecoder().decode(publicB64)));
        return keys.putIfAbsent(kid, k) == null;
    }

    boolean knows(String kid) { return keys.containsKey(kid); }

    static String kidOf(String token) { String[] t = token.split("\\."); return t.length == 5 ? t[1] : null; }

    Set<String> keyIds() { return keys.keySet(); }

    Result verify(String token) {
        String[] t = token.split("\\.");
        if (t.length != 5 || !t[0].equals("v1")) return new Result(false, null, "format");
        Object key = keys.get(t[1]);
        if (key == null) return new Result(false, null, "unknown kid");
        if (!t[2].matches("[A-Za-z0-9_-]{1,64}")) return new Result(false, null, "workspace");
        long exp; try { exp = Long.parseLong(t[3]); } catch (NumberFormatException e) { return new Result(false, null, "expiry"); }
        byte[] msg = String.join(".", t[0], t[1], t[2], t[3]).getBytes(StandardCharsets.US_ASCII);
        byte[] sig; try { sig = Base64.getUrlDecoder().decode(t[4]); } catch (IllegalArgumentException e) { return new Result(false, null, "signature encoding"); }
        try {
            boolean good;
            if (key instanceof byte[] secret) {
                Mac m = Mac.getInstance("HmacSHA256"); m.init(new SecretKeySpec(secret, "HmacSHA256"));
                good = MessageDigest.isEqual(m.doFinal(msg), sig);
            } else {
                Signature sg = Signature.getInstance("Ed25519"); sg.initVerify((PublicKey) key); sg.update(msg); good = sg.verify(sig);
            }
            if (!good) return new Result(false, null, "bad signature");
        } catch (GeneralSecurityException e) { return new Result(false, null, "verify error"); }
        if (exp != 0 && exp < System.currentTimeMillis() / 1000) return new Result(false, null, "expired");
        if (revoked.contains(t[2])) return new Result(false, null, "revoked");
        return new Result(true, t[2], null);
    }
}
