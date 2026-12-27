// RunForMe : connexion Strava (échange du code, synchro des sorties, déconnexion)
// Secrets nécessaires : STRAVA_CLIENT_ID, STRAVA_CLIENT_SECRET (SUPABASE_URL et SUPABASE_SERVICE_ROLE_KEY sont fournis par Supabase)
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
const RUN_TYPES = new Set(["Run", "TrailRun", "VirtualRun"]);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const CID = (Deno.env.get("STRAVA_CLIENT_ID") || "").trim(), CSEC = (Deno.env.get("STRAVA_CLIENT_SECRET") || "").trim();
    if (!CID || !CSEC) return json({ error: "not_configured" }, 500);
    let key = "";
    try { const sk = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}"); key = (Object.values(sk)[0] as string) || ""; } catch (_e) { /* clés secrètes non disponibles */ }
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, key || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
    const jwt = (req.headers.get("Authorization") || "").replace("Bearer ", "");
    const { data: u, error: ue } = await admin.auth.getUser(jwt);
    if (ue || !u?.user) return json({ error: "not_signed_in" }, 401);
    const uid = u.user.id;
    const body = await req.json().catch(() => ({}));
    const action = body.action;

    const tokenCall = async (params: Record<string, string>) => {
      const r = await fetch("https://www.strava.com/oauth/token", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_id: CID, client_secret: CSEC, ...params }) });
      const d = await r.json();
      if (!r.ok) throw new Error((d.message || "token_error") + (d.errors && d.errors[0] ? ` (${d.errors[0].resource || ""} ${d.errors[0].field || ""} ${d.errors[0].code || ""})` : ""));
      return d;
    };

    if (action === "exchange") {
      const d = await tokenCall({ code: String(body.code || ""), grant_type: "authorization_code" });
      const name = d.athlete ? `${d.athlete.firstname || ""} ${d.athlete.lastname || ""}`.trim() : "";
      const { error } = await admin.from("strava_tokens").upsert({ user_id: uid, athlete_id: d.athlete?.id ?? null, athlete_name: name, access_token: d.access_token, refresh_token: d.refresh_token, expires_at: d.expires_at, updated_at: new Date().toISOString() });
      if (error) throw new Error(error.message);
      return json({ ok: true, athlete: name });
    }

    const { data: tok } = await admin.from("strava_tokens").select("*").eq("user_id", uid).maybeSingle();
    if (!tok) return json({ connected: false, runs: [] });
    let access = tok.access_token;
    if (tok.expires_at < Date.now() / 1000 + 120) {
      try {
        const d = await tokenCall({ refresh_token: tok.refresh_token, grant_type: "refresh_token" });
        access = d.access_token;
        await admin.from("strava_tokens").update({ access_token: d.access_token, refresh_token: d.refresh_token, expires_at: d.expires_at, updated_at: new Date().toISOString() }).eq("user_id", uid);
      } catch (_e) {
        await admin.from("strava_tokens").delete().eq("user_id", uid);
        return json({ connected: false, runs: [] });
      }
    }
    const api = async (path: string) => {
      const r = await fetch("https://www.strava.com/api/v3" + path, { headers: { Authorization: "Bearer " + access } });
      if (r.status === 429) throw new Error("rate_limit");
      if (r.status === 401) throw new Error("unauthorized");
      if (!r.ok) return null;
      return r.json();
    };

    if (action === "disconnect") {
      await fetch("https://www.strava.com/oauth/deauthorize", { method: "POST", headers: { Authorization: "Bearer " + access } }).catch(() => {});
      await admin.from("strava_tokens").delete().eq("user_id", uid);
      return json({ ok: true });
    }

    if (action === "sync") {
      const after = Math.floor(Number(body.after || 0) / 1000) || Math.floor(Date.now() / 1000) - 30 * 86400;
      const known = new Set<string>((body.known || []).map(String));
      const list: any[] = [];
      for (let page = 1; page <= 3; page++) {
        const a = await api(`/athlete/activities?after=${after}&per_page=100&page=${page}`);
        if (!a || !a.length) break;
        list.push(...a);
        if (a.length < 100) break;
      }
      const runs: any[] = [];
      let details = 0;
      for (const a of list.filter((x) => RUN_TYPES.has(x.sport_type || x.type)).sort((x, y) => Date.parse(y.start_date) - Date.parse(x.start_date))) {
        const id = "st" + a.id;
        const r: any = {
          id, src: "strava", start: Date.parse(a.start_date), title: a.name, dist: Math.round(a.distance || 0), el: a.elapsed_time || 0, mv: a.moving_time || 0, dur: (a.elapsed_time && a.moving_time && a.moving_time < a.elapsed_time * 0.9) ? a.elapsed_time : (a.moving_time || a.elapsed_time || 0), // séance fractionnée : Strava enlève les récups au pas, la montre les compte
          elev: Math.round(a.total_elevation_gain || 0), avg: a.average_heartrate ? Math.round(a.average_heartrate) : 0, max: a.max_heartrate ? Math.round(a.max_heartrate) : 0,
          poly: a.map?.summary_polyline || "", trail: (a.sport_type || a.type) === "TrailRun",
          cad: a.average_cadence ? Math.round(a.average_cadence * 2) : null, pow: a.average_watts ? Math.round(a.average_watts) : null,
        };
        // détails (découpage au km et courbe cardio) pour les nouvelles sorties, 8 au plus par synchro
        if (!known.has(id) && details < 8) {
          details++;
          const det = await api(`/activities/${a.id}`);
          if (det?.device_name) r.dev = String(det.device_name).slice(0, 60);
          if (det?.calories) r.kcal = Math.round(det.calories);
          if (det?.laps?.length > 1) r.laps = det.laps.map((l: any) => ({ d: Math.round(l.distance || 0), t: l.elapsed_time || l.moving_time || 0, hr: l.average_heartrate ? Math.round(l.average_heartrate) : null }));
          if (det?.splits_metric) r.splits = det.splits_metric.map((s: any) => ({ d: Math.round(s.distance), t: s.moving_time || s.elapsed_time }));
          if (a.has_heartrate) {
            const st = await api(`/activities/${a.id}/streams?keys=time,heartrate&key_by_type=true`);
            const T = st?.time?.data, H = st?.heartrate?.data;
            if (T && H) { const step = Math.max(1, Math.round(T.length / 400)); const hr: number[][] = []; for (let i = 0; i < T.length; i += step) hr.push([T[i], H[i]]); r.hr = hr; }
          }
        }
        runs.push(r);
      }
      return json({ connected: true, athlete: tok.athlete_name || "", runs });
    }
    return json({ error: "unknown_action" }, 400);
  } catch (e) {
    const m = (e as Error).message || "error";
    return json({ error: m === "rate_limit" ? "rate limit" : m }, m === "rate_limit" ? 429 : 500);
  }
});
