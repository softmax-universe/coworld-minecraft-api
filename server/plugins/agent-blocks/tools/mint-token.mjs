#!/usr/bin/env node
// Reference minter for AgentBlocks agent tokens (the platform embeds the same logic).
//   node mint-token.mjs gen-hmac                         -> prints a new base64 secret
//   node mint-token.mjs gen-ed25519                      -> prints {private,public} (PKCS8 / X.509 base64)
//   node mint-token.mjs mint --kid k1 --workspace ws_abc [--exp <epoch|0>] (--secret <b64> | --ed25519-private <b64>)
// Token: v1.<kid>.<workspace>.<exp>.<base64url signature over "v1.<kid>.<workspace>.<exp>">
import crypto from 'node:crypto';

export function mint({ kid, workspace, exp = 0, secret, ed25519Private }) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(workspace) || !/^[A-Za-z0-9_-]{1,32}$/.test(kid)) throw new Error('bad kid/workspace');
  const msg = `v1.${kid}.${workspace}.${exp}`;
  const sig = secret
    ? crypto.createHmac('sha256', Buffer.from(secret, 'base64')).update(msg).digest()
    : crypto.sign(null, Buffer.from(msg), crypto.createPrivateKey({ key: Buffer.from(ed25519Private, 'base64'), format: 'der', type: 'pkcs8' }));
  return `${msg}.${sig.toString('base64url')}`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, ...rest] = process.argv.slice(2);
  const o = {}; for (let i = 0; i < rest.length; i += 2) o[rest[i].replace(/^--/, '')] = rest[i + 1];
  if (cmd === 'gen-hmac') console.log(crypto.randomBytes(32).toString('base64'));
  else if (cmd === 'gen-ed25519') {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    console.log(JSON.stringify({ private: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'), public: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') }));
  } else if (cmd === 'mint') console.log(mint({ kid: o.kid, workspace: o.workspace, exp: o.exp ?? 0, secret: o.secret, ed25519Private: o['ed25519-private'] }));
  else { console.error('usage: gen-hmac | gen-ed25519 | mint --kid --workspace [--exp] --secret|--ed25519-private'); process.exit(2); }
}
