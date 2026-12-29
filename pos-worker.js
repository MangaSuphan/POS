// POS Worker
// v2.0.0-sales: products + sales + members + void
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
          version: "2.0.0-sales"
        });
      }

      if (url.pathname === "/health" && request.method === "GET") {
        return json({
          ok: true,
          version: "2.0.0-sales",
          db_bound: !!env.DB,
          token_configured: !!env.API_TOKEN
        });
      }

      if (!authorized(request, env)) {
        return json({ ok: false, error: "unauthorized" }, 401);
      }

      if (url.pathname === "/products" && request.method === "GET") {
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

      if (url.pathname === "/members" && request.method === "GET") {
        const q = (url.searchParams.get("q") || url.searchParams.get("phone") || "").trim();
        let result;
        if (q) {
          const like = "%" + q + "%";
          result = await env.DB.prepare(
            "SELECT phone, name, points FROM members WHERE phone LIKE ? OR name LIKE ? ORDER BY name COLLATE NOCASE ASC LIMIT 20"
          ).bind(like, like).all();
        } else {
          result = await env.DB.prepare(
            "SELECT phone, name, points FROM members ORDER BY name COLLATE NOCASE ASC LIMIT 20"
          ).all();
        }
        return json({ ok: true, members: result.results || [] });
      }

      if (url.pathname === "/members" && request.method === "POST") {
        const body = await readJson(request);
        const phone = digits(body.phone);
        const name = String(body.name || "").trim().slice(0, 100);
        if (phone.length < 8) {
          return json({ ok: false, error: "invalid_phone" }, 400);
        }
        const now = new Date().toISOString();
        await env.DB.prepare(
          "INSERT INTO members (phone, name, points, created_at, updated_at) VALUES (?, ?, 0, ?, ?) " +
          "ON CONFLICT(phone) DO UPDATE SET name = CASE WHEN excluded.name != '' THEN excluded.name ELSE members.name END, updated_at = excluded.updated_at"
        ).bind(phone, name, now, now).run();
        const member = await env.DB.prepare(
          "SELECT phone, name, points FROM members WHERE phone = ?"
        ).bind(phone).first();
        return json({ ok: true, member: member });
      }

      if (url.pathname === "/sales" && request.method === "POST") {
        return await createSale(request, env);
      }

      const voidMatch = url.pathname.match(/^\/sales\/([^/]+)\/void$/);
      if (voidMatch && request.method === "POST") {
        return await voidSale(decodeURIComponent(voidMatch[1]), env);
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

async function createSale(request, env) {
  const body = await readJson(request);
  const saleId = String(body.id || "").trim();
  const lines = Array.isArray(body.lines) ? body.lines.slice(0, 40) : [];
  if (!saleId || !lines.length) {
    return json({ ok: false, error: "invalid_sale" }, 400);
  }

  const existing = await env.DB.prepare(
    "SELECT id, status FROM sales WHERE id = ?"
  ).bind(saleId).first();
  if (existing) {
    return json({ ok: true, duplicate: true, sale_id: saleId, status: existing.status });
  }

  const cleanLines = [];
  for (const line of lines) {
    const productId = String(line.id || line.product_id || "").trim();
    const qty = intAtLeast(line.qty, 0);
    const price = intAtLeast(line.price, 0);
    if (!productId || qty < 1) {
      return json({ ok: false, error: "invalid_line" }, 400);
    }
    if (price < 1) {
      return json({ ok: false, error: "price_required", product_id: productId }, 400);
    }
    cleanLines.push({
      product_id: productId,
      sku: String(line.sku || "").slice(0, 100),
      title: String(line.title || "").slice(0, 300),
      qty: qty,
      price: price
    });
  }

  const subtotal = cleanLines.reduce((sum, l) => sum + l.qty * l.price, 0);
  const discount = Math.min(intAtLeast(body.discount, 0), subtotal);
  const redeemPoints = intAtLeast(body.redeemPoints ?? body.redeem_points, 0);
  const total = Math.max(0, subtotal - discount - redeemPoints);
  const memberPhone = body.member ? digits(body.member.phone) : "";
  const memberName = body.member ? String(body.member.name || "").trim().slice(0, 100) : "";
  const earnedPoints = memberPhone ? Math.floor(total / 100) : 0;
  const pay = body.pay === "โอน" ? "โอน" : "เงินสด";
  const note = String(body.note || "").slice(0, 500);
  const createdAt = validIso(body.createdAt || body.created_at) || new Date().toISOString();
  const now = new Date().toISOString();

  if (redeemPoints > 0) {
    if (!memberPhone) {
      return json({ ok: false, error: "member_required_for_points" }, 400);
    }
    const member = await env.DB.prepare(
      "SELECT phone, points FROM members WHERE phone = ?"
    ).bind(memberPhone).first();
    if (!member || Number(member.points) < redeemPoints) {
      return json({ ok: false, error: "insufficient_points" }, 409);
    }
  }

  const statements = [];
  const updatedItems = [];

  statements.push(env.DB.prepare(
    "INSERT INTO sales (id, created_at, subtotal, discount, redeem_points, earned_points, total, pay, member_phone, note, status) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed')"
  ).bind(
    saleId, createdAt, subtotal, discount, redeemPoints, earnedPoints,
    total, pay, memberPhone || null, note
  ));

  for (let i = 0; i < cleanLines.length; i++) {
    const line = cleanLines[i];
    const row = await env.DB.prepare(
      "SELECT id, sku, title, data FROM products WHERE id = ?"
    ).bind(line.product_id).first();
    if (!row) {
      return json({ ok: false, error: "product_not_found", product_id: line.product_id }, 404);
    }

    const data = parseData(row.data);
    const currentQty = intAtLeast(data.qty ?? data.quantity ?? data.stock, 0);
    const newQty = Math.max(0, currentQty - line.qty);
    const cut = currentQty - newQty;
    const currentPrice = intAtLeast(data.price ?? data.sale_price, 0);
    const newPrice = currentPrice > 0 ? currentPrice : line.price;

    data.qty = newQty;
    data.price = newPrice;

    statements.push(env.DB.prepare(
      "INSERT INTO sale_items (id, sale_id, product_id, sku, title, qty, price) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).bind(
      saleId + ":" + i, saleId, line.product_id,
      line.sku || row.sku || "", line.title || row.title || "",
      line.qty, line.price
    ));

    statements.push(env.DB.prepare(
      "UPDATE products SET data = ?, updated_at = ? WHERE id = ?"
    ).bind(JSON.stringify(data), now, line.product_id));

    if (cut > 0) {
      statements.push(env.DB.prepare(
        "INSERT INTO stock_movements (id, product_id, sale_id, qty_change, reason, created_at) VALUES (?, ?, ?, ?, 'sale', ?)"
      ).bind(crypto.randomUUID(), line.product_id, saleId, -cut, now));
    }

    updatedItems.push({ id: line.product_id, qty: newQty, price: newPrice });
  }

  if (memberPhone) {
    statements.push(env.DB.prepare(
      "INSERT INTO members (phone, name, points, created_at, updated_at) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT(phone) DO UPDATE SET " +
      "name = CASE WHEN excluded.name != '' THEN excluded.name ELSE members.name END, " +
      "points = MAX(members.points - ? + ?, 0), updated_at = excluded.updated_at"
    ).bind(
      memberPhone, memberName, Math.max(0, earnedPoints - redeemPoints), now, now,
      redeemPoints, earnedPoints
    ));
  }

  await env.DB.batch(statements);

  let memberPointsAfter = null;
  if (memberPhone) {
    const member = await env.DB.prepare(
      "SELECT points FROM members WHERE phone = ?"
    ).bind(memberPhone).first();
    memberPointsAfter = member ? Number(member.points) : null;
  }

  return json({
    ok: true,
    duplicate: false,
    sale_id: saleId,
    subtotal: subtotal,
    discount: discount,
    redeem_points: redeemPoints,
    earned_points: earnedPoints,
    total: total,
    member_phone: memberPhone || null,
    member_points_after: memberPointsAfter,
    items: updatedItems
  });
}

async function voidSale(saleId, env) {
  const sale = await env.DB.prepare(
    "SELECT id, status, redeem_points, earned_points, member_phone FROM sales WHERE id = ?"
  ).bind(saleId).first();
  if (!sale) {
    return json({ ok: false, error: "sale_not_found" }, 404);
  }
  if (sale.status === "voided") {
    return json({ ok: true, duplicate: true, sale_id: saleId, status: "voided" });
  }

  const now = new Date().toISOString();
  const movements = await env.DB.prepare(
    "SELECT product_id, SUM(qty_change) AS change FROM stock_movements WHERE sale_id = ? GROUP BY product_id"
  ).bind(saleId).all();

  const statements = [];
  const updatedItems = [];

  statements.push(env.DB.prepare(
    "UPDATE sales SET status = 'voided', voided_at = ? WHERE id = ?"
  ).bind(now, saleId));

  for (const movement of movements.results || []) {
    const restore = Math.max(0, -Number(movement.change || 0));
    if (restore < 1) continue;
    const row = await env.DB.prepare(
      "SELECT id, data FROM products WHERE id = ?"
    ).bind(movement.product_id).first();
    if (!row) continue;
    const data = parseData(row.data);
    const currentQty = intAtLeast(data.qty ?? data.quantity ?? data.stock, 0);
    const newQty = currentQty + restore;
    data.qty = newQty;
    statements.push(env.DB.prepare(
      "UPDATE products SET data = ?, updated_at = ? WHERE id = ?"
    ).bind(JSON.stringify(data), now, movement.product_id));
    statements.push(env.DB.prepare(
      "INSERT INTO stock_movements (id, product_id, sale_id, qty_change, reason, created_at) VALUES (?, ?, ?, ?, 'void', ?)"
    ).bind(crypto.randomUUID(), movement.product_id, saleId, restore, now));
    updatedItems.push({ id: movement.product_id, qty: newQty });
  }

  if (sale.member_phone) {
    statements.push(env.DB.prepare(
      "UPDATE members SET points = MAX(points + ? - ?, 0), updated_at = ? WHERE phone = ?"
    ).bind(Number(sale.redeem_points || 0), Number(sale.earned_points || 0), now, sale.member_phone));
  }

  await env.DB.batch(statements);

  let memberPointsAfter = null;
  if (sale.member_phone) {
    const member = await env.DB.prepare(
      "SELECT points FROM members WHERE phone = ?"
    ).bind(sale.member_phone).first();
    memberPointsAfter = member ? Number(member.points) : null;
  }

  return json({
    ok: true,
    duplicate: false,
    sale_id: saleId,
    status: "voided",
    member_phone: sale.member_phone || null,
    member_points_after: memberPointsAfter,
    items: updatedItems
  });
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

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

function digits(value) {
  return String(value ?? "").replace(/\D+/g, "");
}

function intAtLeast(value, min) {
  const n = Math.floor(Number(value) || 0);
  return Math.max(min, n);
}

function validIso(value) {
  if (!value) return "";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString();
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
  headers.set("access-control-allow-methods", "GET, POST, OPTIONS");
  headers.set("access-control-allow-headers", "Content-Type, Authorization, X-API-Token");
  return new Response(response.body, {
    status: response.status,
    headers: headers
  });
}