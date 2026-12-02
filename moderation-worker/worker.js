// Paintbox moderation server (a second Cloudflare Worker, sharing the worlds D1 database).
// It sits beside your worlds Worker without touching its code.
// Bindings: D1 database "paintbox-worlds" as DB (the same one).  No password: the /admin routes are open to anyone who knows this server's address.
//
// Players (the game):
//   POST /reports                       {kind: world|player|server, target, target_name, reason, details, reporter, reporter_id, server}
//   POST /servers/heartbeat             {code, name, host, host_id, players, mode, public, player_list}   (hosts, every minute)
//   GET  /moderation?code=CODE          {bans: [player ids], closed: bool}   (hosts check this every minute)
// You (the panel):
//   GET    /admin/reports?status=open|closed|all
//   POST   /admin/reports/:id/close
//   GET    /admin/worlds?q=text&hidden=1
//   DELETE /admin/worlds/:id
//   POST   /admin/worlds/:id/hide   |  /admin/worlds/:id/unhide
//   GET    /admin/servers
//   POST   /admin/servers/:code/close    (the host's game stops hosting within a minute)
//   GET    /admin/bans   |  POST /admin/bans {player_id, name, reason, hours}  |  DELETE /admin/bans/:id

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: cors({ "content-type": "application/json" }) });
const err = (m, s = 400) => json({ error: m }, s);
function cors(h = {}) {
  return { ...h, "access-control-allow-origin": "*", "access-control-allow-headers": "content-type, x-admin-key", "access-control-allow-methods": "GET, POST, DELETE, OPTIONS" };
}
const clean = (s, n) => String(s ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);

let ready = false;
async function schema(env) {
  if (ready) return;
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS mod_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, target TEXT, target_name TEXT, reason TEXT, details TEXT, reporter TEXT, reporter_id TEXT, server TEXT, ip TEXT, status TEXT DEFAULT 'open', t INTEGER)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS mod_servers (code TEXT PRIMARY KEY, name TEXT, host TEXT, host_id TEXT, players INTEGER, mode TEXT, public INTEGER, closed INTEGER DEFAULT 0, seen INTEGER, player_list TEXT DEFAULT '[]')"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS mod_bans (id INTEGER PRIMARY KEY AUTOINCREMENT, player_id TEXT, name TEXT, reason TEXT, until INTEGER, t INTEGER)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS mod_rate (ip TEXT, t INTEGER)"),
  ]);
  ready = true;
}

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { headers: cors() });
    await schema(env);
    const url = new URL(req.url);
    const p = url.pathname.split("/").filter(Boolean);
    const ip = req.headers.get("cf-connecting-ip") || "?";
    const now = Date.now();
    try {
      // ---------------- players ----------------
      if (p[0] === "reports" && req.method === "POST") {
        await env.DB.prepare("DELETE FROM mod_rate WHERE t < ?").bind(now - 3600000).run();
        const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM mod_rate WHERE ip = ?").bind(ip).first();
        if ((n?.n ?? 0) >= 20) return err("Too many reports. Try again later.", 429);
        await env.DB.prepare("INSERT INTO mod_rate VALUES (?, ?)").bind(ip, now).run();
        const b = await req.json();
        const kind = ["world", "player", "server"].includes(b.kind) ? b.kind : "player";
        await env.DB.prepare("INSERT INTO mod_reports (kind, target, target_name, reason, details, reporter, reporter_id, server, ip, t) VALUES (?,?,?,?,?,?,?,?,?,?)")
          .bind(kind, clean(b.target, 80), clean(b.target_name, 60), clean(b.reason, 60), clean(b.details, 500), clean(b.reporter, 40), clean(b.reporter_id, 80), clean(b.server, 40), ip, now).run();
        return json({ ok: true });
      }
      if (p[0] === "servers" && p[1] === "heartbeat" && req.method === "POST") {
        const b = await req.json();
        const code = clean(b.code, 40);
        if (!code) return err("No code.");
        await env.DB.prepare("INSERT INTO mod_servers (code, name, host, host_id, players, mode, public, seen, player_list) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(code) DO UPDATE SET name=excluded.name, host=excluded.host, host_id=excluded.host_id, players=excluded.players, mode=excluded.mode, public=excluded.public, seen=excluded.seen, player_list=excluded.player_list")
          .bind(code, clean(b.name, 60), clean(b.host, 40), clean(b.host_id, 80), Number(b.players) | 0, clean(b.mode, 30), b.public ? 1 : 0, now,
            JSON.stringify((Array.isArray(b.player_list) ? b.player_list : []).slice(0, 40).map(x => ({ name: clean(x?.name, 40), uid: clean(x?.uid, 80) })))).run();
        return json({ ok: true });
      }
      if (p[0] === "moderation" && req.method === "GET") {
        const bans = await env.DB.prepare("SELECT player_id FROM mod_bans WHERE until = 0 OR until > ?").bind(now).all();
        const code = clean(url.searchParams.get("code"), 40);
        const s = code ? await env.DB.prepare("SELECT closed FROM mod_servers WHERE code = ?").bind(code).first() : null;
        return json({ bans: bans.results.map(r => r.player_id), closed: !!s?.closed });
      }

      // ---------------- you ----------------
      if (p[0] === "admin") {
        if (p[1] === "reports") {
          if (p[3] === "close" && req.method === "POST") {
            await env.DB.prepare("UPDATE mod_reports SET status = 'closed' WHERE id = ?").bind(Number(p[2])).run();
            return json({ ok: true });
          }
          const st = url.searchParams.get("status") || "open";
          const q = st === "all" ? env.DB.prepare("SELECT * FROM mod_reports ORDER BY t DESC LIMIT 300")
            : env.DB.prepare("SELECT * FROM mod_reports WHERE status = ? ORDER BY t DESC LIMIT 300").bind(st);
          const r = await q.all();
          // world reports made with the old in-game button
          const old = await env.DB.prepare("SELECT w.id, w.name, w.author, w.reports, w.hidden FROM worlds w WHERE w.reports > 0 ORDER BY w.reports DESC LIMIT 100").all().catch(() => ({ results: [] }));
          return json({ reports: r.results, world_flags: old.results });
        }
        if (p[1] === "worlds") {
          const id = p[2];
          if (!id && req.method === "GET") {
            const q = "%" + clean(url.searchParams.get("q"), 40) + "%";
            const onlyHidden = url.searchParams.get("hidden") === "1";
            const r = await env.DB.prepare("SELECT id, name, author, descr, plays, reports, hidden, updated, size FROM worlds WHERE (name LIKE ? OR author LIKE ?)" + (onlyHidden ? " AND hidden = 1" : "") + " ORDER BY updated DESC LIMIT 200").bind(q, q).all();
            return json({ worlds: r.results });
          }
          if (id && req.method === "DELETE") {
            await env.DB.prepare("DELETE FROM worlds WHERE id = ?").bind(id).run();
            await env.DB.prepare("DELETE FROM reports WHERE world = ?").bind(id).run().catch(() => {});
            await env.DB.prepare("UPDATE mod_reports SET status = 'closed' WHERE kind = 'world' AND target = ?").bind(id).run();
            return json({ ok: true });
          }
          if (id && p[3] === "hide") {
            await env.DB.prepare("UPDATE worlds SET hidden = 1 WHERE id = ?").bind(id).run();
            return json({ ok: true });
          }
          if (id && p[3] === "unhide") {
            await env.DB.prepare("UPDATE worlds SET hidden = 0, reports = 0 WHERE id = ?").bind(id).run();
            await env.DB.prepare("DELETE FROM reports WHERE world = ?").bind(id).run().catch(() => {});
            return json({ ok: true });
          }
        }
        if (p[1] === "servers") {
          if (p[3] === "close" && req.method === "POST") {
            await env.DB.prepare("UPDATE mod_servers SET closed = 1 WHERE code = ?").bind(p[2]).run();
            return json({ ok: true });
          }
          if (p[3] === "reopen" && req.method === "POST") {
            await env.DB.prepare("UPDATE mod_servers SET closed = 0 WHERE code = ?").bind(p[2]).run();
            return json({ ok: true });
          }
          await env.DB.prepare("DELETE FROM mod_servers WHERE seen < ?").bind(now - 86400000).run();
          const r = await env.DB.prepare("SELECT *, (seen > ?) AS live FROM mod_servers ORDER BY seen DESC").bind(now - 150000).all();
          return json({ servers: r.results });
        }
        if (p[1] === "bans") {
          if (req.method === "POST") {
            const b = await req.json();
            const hours = Number(b.hours) || 0;
            await env.DB.prepare("INSERT INTO mod_bans (player_id, name, reason, until, t) VALUES (?,?,?,?,?)")
              .bind(clean(b.player_id, 80), clean(b.name, 60), clean(b.reason, 200), hours > 0 ? now + hours * 3600000 : 0, now).run();
            return json({ ok: true });
          }
          if (req.method === "DELETE" && p[2]) {
            await env.DB.prepare("DELETE FROM mod_bans WHERE id = ?").bind(Number(p[2])).run();
            return json({ ok: true });
          }
          const r = await env.DB.prepare("SELECT * FROM mod_bans ORDER BY t DESC").all();
          return json({ bans: r.results });
        }
      }
      return err("Not found.", 404);
    } catch (e) {
      return err(String(e?.message || e), 500);
    }
  },
};
