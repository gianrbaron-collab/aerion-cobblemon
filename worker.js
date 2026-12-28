// Cloudflare Worker: login com Discord.
// Variáveis: CLIENT_ID, CLIENT_SECRET (secret), SESSION_SECRET (secret), SITE_URL
const b64 = s => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function assinar(texto, segredo) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(segredo),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(texto));
  return b64(String.fromCharCode(...new Uint8Array(sig)));
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const redirect_uri = url.origin + "/callback";

    if (url.pathname === "/login") {
      const state = crypto.randomUUID();
      const destino = "https://discord.com/oauth2/authorize?" + new URLSearchParams(
        { client_id: env.CLIENT_ID, response_type: "code", scope: "identify", redirect_uri, state });
      return new Response(null, { status: 302, headers: {
        Location: destino,
        "Set-Cookie": `state=${state}; HttpOnly; Secure; SameSite=Lax; Max-Age=600; Path=/` } });
    }

    if (url.pathname === "/callback") {
      const state = url.searchParams.get("state");
      const cookies = (req.headers.get("Cookie") || "").split("; ");
      if (!state || !cookies.includes("state=" + state))
        return new Response("Login expirado. Tente de novo.", { status: 400 });

      const t = await fetch("https://discord.com/api/oauth2/token", { method: "POST",
        body: new URLSearchParams({ client_id: env.CLIENT_ID, client_secret: env.CLIENT_SECRET,
          grant_type: "authorization_code", code: url.searchParams.get("code") || "", redirect_uri }) });
      if (!t.ok) return new Response("Não foi possível entrar com o Discord.", { status: 400 });
      const { access_token } = await t.json();

      const u = await fetch("https://discord.com/api/users/@me",
        { headers: { Authorization: "Bearer " + access_token } });
      if (!u.ok) return new Response("Não foi possível ler sua conta.", { status: 400 });
      const { id, username } = await u.json();

      const dados = b64(JSON.stringify({ id, username, exp: Date.now() + 3600000 }));
      const token = dados + "." + await assinar(dados, env.SESSION_SECRET);
      return Response.redirect(env.SITE_URL + "#dc=" + token, 302);
    }
    return new Response("Não encontrado", { status: 404 });
  }
};
