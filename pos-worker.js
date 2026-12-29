// trigger build
// POS Worker
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return cors(new Response(null, { status: 204 }));
    }

    try {
      if (url.pathname === "/" && request.method === "GET") {
        return json({
          ok: true,
          service: "mangasuphan-pos",
          version: "1.0.0-readonly"
        });
      }

      if (url.pathname === "/health" && request.method === "GET") {
        return json({
          ok: true,
          db_bound: !!env.DB,
          token_configured: !!env.API_TOKEN
        });
      }

      if (url.pathname === "/products" && request.method === "GET") {
        if (!authorized(request, env)) {
          return json({ ok: false, error: "unauthorized" }, 401);
        }

        const result = await env.DB.prepare(
          "SELECT id, sku, title, data, updated_at FROM products ORDER BY title COLLATE NOCASE ASC"
        ).all();

        const items = (result.results || []).map((row) => {
          const data = parseData(row.data);
          return {
            id: row.id,
            sku: row.sku,
            title: row.title,
            updated_at: row.updated_at,
            price: data.price ?? data.sale_price ?? null,
            qty: data.qty ?? data.quantity ?? data.stock ?? 0,
            pub: data.pub ?? data.publisher ?? "",
            cover: data.cover ?? data.image ?? data.img ?? data.cover_url ?? "",
            data: data
          };
        });

        return json({
          ok: true,
          count: items.length,
          items: items
        });
      }

      return json({ ok: false, error: "not_found" }, 404);
    } catch (err) {
      return json({
        ok: false,
        error: "server_error",
        message: String(err && err.message ? err.message : err)
      }, 500);
    }
  }
};

function authorized(request, env) {
  if (!env.API_TOKEN) return false;
  const headerToken = request.headers.get("x-api-token") || "";
  const auth = request.headers.get("authorization") || "";
  const bearer = auth.toLowerCase().startsWith("bearer ")
    ? auth.slice(7)
    : "";
  return headerToken === env.API_TOKEN || bearer === env.API_TOKEN;
}

function parseData(value) {
  if (!value) return {};
  if (typeof value === "object") return value;
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

function json(data, status = 200) {
  return cors(new Response(JSON.stringify(data), {
    status: status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    }
  }));
}

function cors(response) {
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", "*");
  headers.set("access-control-allow-methods", "GET, OPTIONS");
  headers.set("access-control-allow-headers", "Content-Type, Authorization, X-API-Token");
  return new Response(response.body, {
    status: response.status,
    headers: headers
  });
}