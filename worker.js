// Cloudflare Worker: login com Discord.
// Variáveis: CLIENT_ID, CLIENT_SECRET, SESSION_SECRET, SITE_URL,
// MP_ACCESS_TOKEN, DISCORD_WEBHOOK. Banco KV (binding): PEDIDOS
const b64 = s => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function assinar(texto, segredo) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(segredo),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(texto));
  return b64(String.fromCharCode(...new Uint8Array(sig)));
}

// Preços que valem na cobrança. Mantenha iguais aos do index.html.
const PRODUTOS = {
  alado: ["VIP Alado", "15.90"], celeste: ["VIP Celeste", "36.90"], solar: ["VIP Solar", "54.90"],
  astral: ["VIP Astral", "85.90"], soberano: ["VIP Soberano", "149.90"]
};

async function lerLogin(token, segredo) {
  const [dados, sig] = (token || "").split(".");
  if (!dados || sig !== await assinar(dados, segredo)) return null;
  const u = JSON.parse(atob(dados.replace(/-/g, "+").replace(/_/g, "/")));
  return u.exp > Date.now() ? u : null;
}

const mp = (env, caminho, opcoes = {}) => fetch("https://api.mercadopago.com" + caminho,
  { ...opcoes, headers: { Authorization: "Bearer " + env.MP_ACCESS_TOKEN,
    "Content-Type": "application/json", ...opcoes.headers } });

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
    if (url.pathname === "/pagar") {
      const q = url.searchParams;
      const login = await lerLogin(q.get("dc"), env.SESSION_SECRET);
      const id = q.get("produto"), nick = q.get("nick") || "", email = q.get("email") || "";
      if (!login) return new Response("Login expirado. Conecte o Discord de novo.", { status: 401 });
      if (!Object.hasOwn(PRODUTOS, id) || !/^[A-Za-z0-9_]{3,16}$/.test(nick) || !email.includes("@"))
        return new Response("Dados inválidos.", { status: 400 });
      const [nome, preco] = PRODUTOS[id];
      const r = await mp(env, "/v1/orders", { method: "POST",
        headers: { "X-Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({ type: "online", processing_mode: "manual", total_amount: preco,
          external_reference: `${login.id}-${nick}-${id}`, payer: { email },
          config: { online: { success_url: env.SITE_URL, auto_return: "approved" },
            payment_method: { not_allowed_types: ["ticket"] } },
          items: [{ title: nome, quantity: 1, unit_price: preco }] }) });
      const pedido = await r.json();
      if (!r.ok) { console.log(JSON.stringify(pedido));
        return new Response("Não foi possível criar o pagamento. Abra um ticket.", { status: 502 }); }
      return Response.redirect(pedido.checkout_url, 302);
    }

    if (url.pathname === "/aviso" && req.method === "POST") {
      const corpo = await req.json().catch(() => ({}));
      const id = url.searchParams.get("data.id") || corpo.data?.id;
      if (!/^[A-Za-z0-9]+$/.test(id || "")) return new Response("ok");
      // Nunca confia no aviso: consulta o pedido direto no Mercado Pago
      const r = await mp(env, "/v1/orders/" + id);
      if (!r.ok) return new Response("erro", { status: 502 });
      const o = await r.json();
      if (o.status !== "processed" || await env.PEDIDOS.get(id)) return new Response("ok");
      const [discord, nick, produto] = o.external_reference.split(/-(.*?)-(.*)/).filter(Boolean);
      const envio = await fetch(env.DISCORD_WEBHOOK, { method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ allowed_mentions: { parse: [] },
          content: `✅ **Pagamento aprovado**\nComprador: <@${discord}>\nNick: \`${nick}\`\nProduto: ${PRODUTOS[produto]?.[0] || produto}\nValor: R$ ${o.total_amount}\nPedido: ${id}` }) });
      if (!envio.ok) return new Response("erro", { status: 502 });
      await env.PEDIDOS.put(id, JSON.stringify({ discord, nick, produto, data: new Date().toISOString() }));
      return new Response("ok");
    }

    return new Response("Não encontrado", { status: 404 });
  }
};
