"use strict";

/**
 * كشري زمان — المنيو الحيّ.
 *
 * GET /api/menu  →  { sections: [...], updated_at }
 *
 * الموقع بيقرا من هنا قبل ما يرسم، فالتعديل في لوحة التحكم بيظهر في الموقع
 * في أقل من دقيقة بدون rebuild.
 *
 * Environment (Vercel):
 *   SUPABASE_URL            https://xxxx.supabase.co
 *   SUPABASE_SERVICE_KEY    service_role key — سيرفر بس، مبيتحطش في المتصفح
 */

const SB_URL = String(process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const SB_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || "";

function sb(path) {
  return fetch(SB_URL + path, {
    headers: { apikey: SB_KEY, authorization: "Bearer " + SB_KEY, accept: "application/json" },
  }).then((r) => {
    if (!r.ok) throw new Error("supabase " + r.status + " " + path);
    return r.json();
  });
}

module.exports = async function handler(req, res) {
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("cache-control", "public, s-maxage=60, stale-while-revalidate=600");

  if (req.method !== "GET") {
    res.status(405).json({ ok: false, error: "method_not_allowed" });
    return;
  }
  if (!SB_URL || !SB_KEY) {
    res.status(503).json({ ok: false, error: "not_configured" });
    return;
  }

  try {
    const [sections, items] = await Promise.all([
      sb("/rest/v1/menu_sections?select=id,name,note,image_url,sort,visible&order=sort.asc,id.asc"),
      sb("/rest/v1/menu_items?select=id,section_id,name,detail,price,available,image_url,sort&order=sort.asc,id.asc"),
    ]);

    const bySection = new Map();
    for (const it of items) {
      if (!bySection.has(it.section_id)) bySection.set(it.section_id, []);
      bySection.get(it.section_id).push({
        id: it.id,
        name: it.name,
        detail: it.detail || null,
        price: it.price == null ? null : Number(it.price),
        available: it.available !== false,
        image: it.image_url || null,
      });
    }

    const out = sections
      .filter((s) => s.visible !== false)
      .map((s) => ({
        id: s.id,
        name: s.name,
        note: s.note || null,
        image: s.image_url || null,
        items: bySection.get(s.id) || [],
      }))
      .filter((s) => s.items.length > 0);

    res.status(200).json({ ok: true, updated_at: new Date().toISOString(), sections: out });
  } catch (e) {
    console.error(JSON.stringify({ kz_menu_error: String((e && e.message) || e) }));
    res.status(502).json({ ok: false, error: "upstream_unavailable" });
  }
};
