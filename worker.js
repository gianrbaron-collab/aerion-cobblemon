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
  astral: ["VIP Astral", "85.90"], soberano: ["VIP Soberano", "149.90"],
  "chave-1-3": ["Chave lendária gen 1–3", "27.90"], "chave-4-6": ["Chave lendária gen 4–6", "27.90"],
  "chave-7-9": ["Chave lendária gen 7–9", "27.90"], "chave-universal": ["Chave lendária universal (gen 1–9)", "37.90"]
};

// Variável CUPONS, ex.: BEMVINDO=10,AERION15=15 (código=porcentagem)
function descontoDe(env, codigo) {
  const c = (codigo || "").trim().toUpperCase();
  for (const par of (env.CUPONS || "").split(",")) {
    const [nome, valor] = par.split("=").map(x => (x || "").trim());
    const n = Number(valor);
    if (c && nome.toUpperCase() === c && Number.isInteger(n) && n > 0 && n <= 90) return n;
  }
  return 0;
}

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
    if (url.pathname === "/cupom")
      return Response.json({ desconto: descontoDe(env, url.searchParams.get("c")) },
        { headers: { "Access-Control-Allow-Origin": new URL(env.SITE_URL).origin } });

    if (url.pathname === "/pagar") {
      const q = url.searchParams;
      const login = await lerLogin(q.get("dc"), env.SESSION_SECRET);
      const nick = q.get("nick") || "", email = q.get("email") || "";
      const itens = [], vistos = new Set();
      let centavos = 0, vips = 0;
      const cupom = (q.get("cupom") || "").trim().toUpperCase();
      const desconto = descontoDe(env, cupom);
      if (cupom && !desconto) return new Response("Cupom inválido. Volte e confira.", { status: 400 });
      for (const parte of (q.get("itens") || "").split(",")) {
        const [id, n] = parte.split(":"), qtd = Number(n);
        const vip = !id.startsWith("chave");
        if (!Object.hasOwn(PRODUTOS, id) || vistos.has(id) || !Number.isInteger(qtd) || qtd < 1 || qtd > (vip ? 1 : 10))
          return new Response("Carrinho inválido.", { status: 400 });
        vistos.add(id);
        if (vip) vips++;
        const [nome, preco] = PRODUTOS[id];
        const unidade = Math.round(Math.round(preco * 100) * (100 - desconto) / 100);
        centavos += unidade * qtd;
        itens.push({ title: nome, quantity: qtd, unit_price: (unidade / 100).toFixed(2) });
      }
      if (vips > 1 || !/^[A-Za-z0-9_]{3,16}$/.test(nick) || !email.includes("@"))
        return new Response("Dados inválidos.", { status: 400 });
      const total = (centavos / 100).toFixed(2), ref = crypto.randomUUID();
      await env.PEDIDOS.put("ref:" + ref, JSON.stringify({ discord: login.id, nick, itens, cupom }));
      const r = await mp(env, "/v1/orders", { method: "POST",
        headers: { "X-Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({ type: "online", processing_mode: "manual", total_amount: total,
          external_reference: ref, payer: { email },
          config: { online: { success_url: env.SITE_URL, auto_return: "approved" },
            payment_method: { not_allowed_types: ["ticket"] } },
          items: itens }) });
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
      const salvo = await env.PEDIDOS.get("ref:" + o.external_reference, "json");
      if (!salvo) return new Response("erro", { status: 404 });
      const { discord, nick, itens, cupom } = salvo;
      const lista = itens.map(i => `• ${i.quantity}x ${i.title}`).join("\n");
      const envio = await fetch(env.DISCORD_WEBHOOK, { method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ allowed_mentions: { parse: [] },
          content: `✅ **Pagamento aprovado**\nComprador: <@${discord}>\nNick: \`${nick}\`\nItens:\n${lista}\nCupom: ${cupom || "nenhum"}\nValor: R$ ${o.total_amount}\nPedido: ${id}` }) });
      if (!envio.ok) return new Response("erro", { status: 502 });
      await env.PEDIDOS.put(id, JSON.stringify({ discord, nick, itens, data: new Date().toISOString() }));
      return new Response("ok");
    }

    return new Response("Não encontrado", { status: 404 });
  }
};
