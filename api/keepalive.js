// Gọi Supabase mỗi ngày (Vercel Cron) để project gói Free không bị tạm dừng vì "không hoạt động 7 ngày".
export default async function handler(req, res) {
  const url = process.env.VITE_SUPABASE_URL;
  const key = process.env.VITE_SUPABASE_ANON_KEY;
  if (!url || !key) return res.status(500).json({ ok: false, error: 'Thiếu biến môi trường Supabase' });
  try {
    const r = await fetch(`${url}/rest/v1/sections?select=id&limit=1`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
    });
    return res.status(200).json({ ok: r.ok, status: r.status, at: new Date().toISOString() });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e) });
  }
}
