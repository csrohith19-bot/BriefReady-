import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { initDb, q, transaction, isHosted, closeDb } from "./db.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || (process.env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1");
const SESSION_DAYS = 7;
const COOKIE_SECURE = process.env.COOKIE_SECURE === "1" || (process.env.NODE_ENV === "production" && process.env.COOKIE_SECURE !== "0");

const now = () => Date.now();
const json = (res, status, value, extra = {}) => {
  const body = JSON.stringify(value);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extra });
  res.end(body);
};
const fail = (status, message) => { const e = new Error(message); e.status = status; throw e; };
const cookieHeader = (token, clear = false) => {
  const value = clear ? "br_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0" :
    "br_session=" + token + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + (SESSION_DAYS * 86400) + (COOKIE_SECURE ? "; Secure" : "");
  return { "Set-Cookie": value };
};
function getToken(req) {
  const cookies = Object.fromEntries((req.headers.cookie || "").split(";").map(x => x.trim()).filter(Boolean).map(x => {
    const i = x.indexOf("="); return [x.slice(0, i), x.slice(i + 1)];
  }));
  return cookies.br_session || "";
}
async function auth(req) {
  const token = getToken(req);
  if (!token) return null;
  const row = await q("SELECT user_id, expires_at FROM sessions WHERE token_hash=?").get(crypto.createHash("sha256").update(token).digest("hex"));
  if (!row || row.expires_at < now()) return null;
  return row.user_id;
}
async function requireUser(req) {
  const id = await auth(req);
  if (!id) fail(401, "Please log in to continue.");
  return id;
}
async function readJson(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === "object" && !Buffer.isBuffer(req.body)) return req.body;
    const parsed = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : String(req.body);
    if (!parsed) return {};
    try { return JSON.parse(parsed); } catch { fail(400, "Invalid JSON request."); }
  }
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 14 * 1024 * 1024) fail(413, "Request is too large.");
  }
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { fail(400, "Invalid JSON request."); }
}
async function createSession(userId) {
  const token = crypto.randomBytes(32).toString("base64url");
  await q("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)").run(
    crypto.createHash("sha256").update(token).digest("hex"), userId, now() + SESSION_DAYS * 86400000
  );
  return token;
}
function hashPassword(password) {
  if (typeof password !== "string" || password.length < 8 || password.length > 200) fail(400, "Password must be at least 8 characters.");
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(password, salt, 64);
  return salt.toString("hex") + ":" + key.toString("hex");
}
function checkPassword(password, stored) {
  if (typeof password !== "string" || !stored || !stored.includes(":")) return false;
  const [salt, key] = stored.split(":");
  try { return crypto.timingSafeEqual(crypto.scryptSync(password, Buffer.from(salt, "hex"), 64), Buffer.from(key, "hex")); }
  catch { return false; }
}
async function publicUser(row, viewerId) {
  const followers = (await q("SELECT follower_id FROM follows WHERE followed_id=?").all(row.id)).map(x => x.follower_id);
  const following = (await q("SELECT followed_id FROM follows WHERE follower_id=?").all(row.id)).map(x => x.followed_id);
  const reviews = await q("SELECT r.deal_id AS dealId,r.from_user_id AS fromId,u.name AS fromName,r.rating,r.text,r.created_at AS created FROM reviews r JOIN users u ON u.id=r.from_user_id WHERE r.to_user_id=? ORDER BY r.created_at DESC").all(row.id);
  const user = { id: row.id, name: row.name, role: row.role, username: row.username, headline: row.headline, about: row.about,
    organization: row.organization, skills: JSON.parse(row.skills_json || "[]"), portfolio: row.portfolio, followers, following, reviews, created: row.created_at };
  if (row.id === viewerId) { user.email = row.email; user.phone = row.phone; }
  return user;
}
async function addNotification(recipientId, type, groupKey, data = {}) {
  if (!recipientId || recipientId === data.actorId) return;
  const existing = await q("SELECT * FROM notifications WHERE recipient_id=? AND group_key=?").get(recipientId, groupKey);
  const item = { ...data, created: now() };
  if (existing) {
    const items = JSON.parse(existing.items_json || "[]"); items.push(item);
    await q("UPDATE notifications SET count=count+1, latest_at=?, is_read=0, items_json=? WHERE id=?")
      .run(now(), JSON.stringify(items), existing.id);
  } else {
    await q("INSERT INTO notifications(id,recipient_id,type,group_key,count,created_at,latest_at,is_read,items_json) VALUES(?,?,?,?,1,?,?,0,?)")
      .run(crypto.randomUUID(), recipientId, type, groupKey, now(), now(), JSON.stringify([item]));
  }
}
async function stateFor(viewerId) {
  if (!viewerId) return { session: null, users: [], posts: [], deals: [], notifications: [], messageRequests: [], conversations: [] };
  const users = [];
  for (const row of await q("SELECT * FROM users ORDER BY created_at").all()) users.push(await publicUser(row, viewerId));

  const posts = [];
  for (const p of await q("SELECT * FROM posts ORDER BY created_at DESC").all()) {
    const comments = await q("SELECT c.id,c.user_id AS userId,u.name,c.text,c.status,c.created_at AS created FROM post_comments c JOIN users u ON u.id=c.user_id WHERE c.post_id=? ORDER BY c.created_at").all(p.id);
    const allOffers = await q("SELECT o.id,o.user_id AS userId,u.name,o.amount,o.deadline,o.message,o.created_at AS created FROM offers o JOIN users u ON u.id=o.user_id WHERE o.post_id=? ORDER BY o.created_at DESC").all(p.id);
    const active = await q("SELECT id FROM deals WHERE post_id=? AND rejected=0").get(p.id);
    let offers = allOffers.filter(o => p.user_id === viewerId || o.userId === viewerId);
    if (active) offers = [];
    const media = (await q("SELECT id,name,content_type,data FROM post_media WHERE post_id=?").all(p.id)).map(m => ({
      id: m.id, name: m.name, type: m.content_type, data: "data:" + m.content_type + ";base64," + Buffer.from(m.data).toString("base64")
    }));
    posts.push({ id: p.id, userId: p.user_id, title: p.title, description: p.description, deadline: p.deadline,
      tags: JSON.parse(p.tags_json || "[]"), media, comments, offers, visibility: p.visibility, hasActiveDeal:!!active, created: p.created_at });
  }

  const deals = [];
  for (const d of await q("SELECT * FROM deals WHERE client_id=? OR freelancer_id=? ORDER BY created_at DESC").all(viewerId, viewerId)) {
    const history = await q("SELECT event,by_name AS by,stage,created_at AS at FROM deal_events WHERE deal_id=? ORDER BY created_at").all(d.id);
    const reviews = {};
    for (const r of await q("SELECT from_user_id,rating,text,created_at FROM reviews WHERE deal_id=?").all(d.id)) {
      reviews[r.from_user_id === d.client_id ? "client" : "freelancer"] = { rating: r.rating, text: r.text, created: r.created_at };
    }
    deals.push({ id: d.id, postId: d.post_id, clientId: d.client_id, freelancerId: d.freelancer_id,
      offer: JSON.parse(d.offer_json), otherOffers: JSON.parse(d.other_offers_json || "[]"),
      clientConfirmed: !!d.client_confirmed, freelancerConfirmed: !!d.freelancer_confirmed, stage: d.stage,
      rejected: !!d.rejected, rejectedBy: d.rejected_by, rejectedAt: d.rejected_at, startedAt: d.started_at,
      receivedAt: d.received_at, created: d.created_at, history, reviews });
  }

  const notifications = (await q("SELECT id,recipient_id AS recipientId,type,group_key AS groupKey,count,created_at AS created,latest_at AS latest,is_read AS read,items_json AS itemsJson FROM notifications WHERE recipient_id=? ORDER BY latest_at DESC").all(viewerId))
    .map(n => ({ id:n.id, recipientId:n.recipientId, type:n.type, groupKey:n.groupKey, count:n.count, created:n.created, latest:n.latest, read:!!n.read, items:JSON.parse(n.itemsJson || "[]") }));
  const messageRequests = (await q("SELECT * FROM message_requests WHERE from_id=? OR to_id=? ORDER BY created_at DESC").all(viewerId, viewerId))
    .map(r => ({ id:r.id, fromId:r.from_id, toId:r.to_id, postId:r.post_id, message:r.message, status:r.status, conversationId:r.conversation_id, created:r.created_at }));

  const conversations = [];
  for (const c of await q("SELECT c.id,c.created_at FROM conversations c JOIN conversation_members m ON m.conversation_id=c.id WHERE m.user_id=? ORDER BY c.created_at DESC").all(viewerId)) {
    const participants = (await q("SELECT user_id FROM conversation_members WHERE conversation_id=?").all(c.id)).map(x => x.user_id);
    const messages = await q("SELECT id,from_id AS fromId,text,created_at AS created FROM messages WHERE conversation_id=? ORDER BY created_at").all(c.id);
    conversations.push({ id:c.id, participants, messages, created:c.created_at });
  }
  return { session: viewerId, users, posts, deals, notifications, messageRequests, conversations };
}
async function requirePostOwner(userId, postId) {
  const post = await q("SELECT * FROM posts WHERE id=?").get(postId);
  if (!post) fail(404, "Project not found.");
  if (post.user_id !== userId) fail(403, "Only the project owner can do that.");
  return post;
}
async function dealRow(userId, dealId) {
  const d = await q("SELECT * FROM deals WHERE id=?").get(dealId);
  if (!d) fail(404, "Deal not found.");
  if (d.client_id !== userId && d.freelancer_id !== userId) fail(403, "This deal is not yours.");
  return d;
}
async function event(dealId, eventText, userId, userName, stage = null) {
  await q("INSERT INTO deal_events(id,deal_id,event,by_user_id,by_name,stage,created_at) VALUES(?,?,?,?,?,?,?)")
    .run(crypto.randomUUID(), dealId, eventText, userId || null, userName, stage, now());
}
async function dispatch(req, res) {
  const url = new URL(req.url, "http://localhost");
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const method = req.method || "GET";
  let body = {};
  if (method !== "GET" && method !== "HEAD") {
    try { body = await readJson(req); }
    catch (e) { return json(res,e.status||400,{error:e.message||"Invalid request body."}); }
  }
  try {
    if (method !== "GET" && method !== "HEAD") {
      const origin = req.headers.origin;
      if (origin && new URL(origin).host !== req.headers.host) return json(res, 403, { error:"Cross-origin request blocked." });
    }
    if (parts[0] === "api" && parts[1] === "health" && method === "GET") {
      await q("SELECT 1 AS ok").get();
      return json(res,200,{status:"ok"});
    }
    if (parts[0] === "api" && parts[1] === "state" && method === "GET") return json(res, 200, { state:await stateFor(await auth(req)) });
    if (parts[0] === "api" && parts[1] === "register" && method === "POST") {
      const name = String(body.name || "").trim(); const email = String(body.email || "").trim().toLowerCase();
      const role = body.role === "client" ? "client" : "freelancer";
      if (name.length < 2 || name.length > 100 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) fail(400, "Enter a valid name and email.");
      if (await q("SELECT id FROM users WHERE email=?").get(email)) fail(409, "An account with this email already exists.");
      let username = name.toLowerCase().replace(/[^a-z0-9]+/g, ".").replace(/^\.+|\.+$/g, "") || "member";
      username += String(crypto.randomInt(100, 1000));
      const id = crypto.randomUUID();
      await q("INSERT INTO users(id,name,email,password_hash,role,username,created_at) VALUES(?,?,?,?,?,?,?)")
        .run(id,name,email,hashPassword(body.password),role,username,now());
      const token = await createSession(id);
      return json(res, 201, { state:await stateFor(id) }, cookieHeader(token));
    }
    if (parts[0] === "api" && parts[1] === "login" && method === "POST") {
      const email = String(body.email || "").trim().toLowerCase();
      const user = await q("SELECT * FROM users WHERE email=?").get(email);
      if (!user || !checkPassword(body.password, user.password_hash)) fail(401, "Email or password is incorrect.");
      const token = await createSession(user.id);
      return json(res, 200, { state:await stateFor(user.id) }, cookieHeader(token));
    }
    if (parts[0] === "api" && parts[1] === "logout" && method === "POST") {
      const token = getToken(req);
      if (token) await q("DELETE FROM sessions WHERE token_hash=?").run(crypto.createHash("sha256").update(token).digest("hex"));
      return json(res, 200, { state:await stateFor(null) }, cookieHeader("", true));
    }

    const userId = await requireUser(req);
    const me = await q("SELECT * FROM users WHERE id=?").get(userId);
    if (parts[0] === "api" && parts[1] === "profile" && method === "PATCH") {
      const username = String(body.username || "").replace(/^@/,"").trim();
      if (!/^[A-Za-z0-9_.]{3,24}$/.test(username)) fail(400, "Username must be 3-24 letters, numbers, dots, or underscores.");
      if (await q("SELECT id FROM users WHERE lower(username)=lower(?) AND id<>?").get(username,userId)) fail(409, "That username is already taken.");
      await q("UPDATE users SET name=?,username=?,headline=?,about=?,phone=?,organization=?,skills_json=?,portfolio=? WHERE id=?")
        .run(String(body.name||"").trim(),username,String(body.headline||""),String(body.about||""),String(body.phone||""),
          String(body.organization||""),JSON.stringify(Array.isArray(body.skills)?body.skills:[]),String(body.portfolio||""),userId);
      return json(res, 200, { state:await stateFor(userId) });
    }
    if (parts[0] === "api" && parts[1] === "posts" && parts.length === 2 && method === "POST") {
      if (me.role !== "client") fail(403,"Only clients can publish project posts.");
      const title = String(body.title||"").trim(), description = String(body.description||"").trim();
      if (!title || title.length > 100 || !description) fail(400, "A title and description are required.");
      const id = crypto.randomUUID();
      await transaction(async () => {
        await q("INSERT INTO posts(id,user_id,title,description,deadline,tags_json,visibility,created_at) VALUES(?,?,?,?,?,?,?,?)")
          .run(id,userId,title,description,String(body.deadline||""),JSON.stringify(Array.isArray(body.tags)?body.tags:[]),"public",now());
        const media = Array.isArray(body.media) ? body.media.slice(0,4) : [];
        for (const item of media) {
          if (!item || typeof item.data !== "string" || !item.data.startsWith("data:")) continue;
          const match = /^data:([^;,]+);base64,(.+)$/.exec(item.data);
          if (!match || !/^(image|video)\//.test(match[1])) continue;
          const bytes = Buffer.from(match[2],"base64");
          if (bytes.length > 2*1024*1024) continue;
          await q("INSERT INTO post_media(id,post_id,name,content_type,data) VALUES(?,?,?,?,?)")
            .run(crypto.randomUUID(),id,String(item.name||"file").slice(0,255),match[1],bytes);
        }
      });
      return json(res, 201, { state:await stateFor(userId) });
    }
    if (parts[0] === "api" && parts[1] === "posts" && parts.length === 3 && method === "DELETE") {
      await requirePostOwner(userId,parts[2]); await q("DELETE FROM posts WHERE id=?").run(parts[2]);
      return json(res, 200, { state:await stateFor(userId) });
    }
    if (parts[0] === "api" && parts[1] === "posts" && parts[3] === "comments" && method === "POST") {
      const p = await q("SELECT * FROM posts WHERE id=?").get(parts[2]); if (!p) fail(404,"Project not found.");
      const text = String(body.text||"").trim(); if (text.length < 2) fail(400,"Write a comment first.");
      const status = ["Confirmed","Unclear","Missing","Comment"].includes(body.status) ? body.status : "Comment";
      await q("INSERT INTO post_comments(id,post_id,user_id,text,status,created_at) VALUES(?,?,?,?,?,?)")
        .run(crypto.randomUUID(),p.id,userId,text,status,now());
      await addNotification(p.user_id,"project_activity","project:"+p.id,{actorId:userId,actorName:me.name,postId:p.id,projectTitle:p.title,text:"commented on your project"});
      return json(res, 201, { state:await stateFor(userId) });
    }
    if (parts[0] === "api" && parts[1] === "posts" && parts[3] === "offers" && parts.length === 4 && method === "POST") {
      const p = await q("SELECT * FROM posts WHERE id=?").get(parts[2]); if (!p) fail(404,"Project not found.");
      if (me.role !== "freelancer") fail(403,"Only freelancers can send offers.");
      if (p.user_id === userId) fail(403,"You cannot offer on your own project.");
      if (await q("SELECT id FROM deals WHERE post_id=? AND rejected=0").get(p.id)) fail(409,"This project is no longer accepting offers.");
      const amount = Number(body.amount); if (!Number.isInteger(amount)||amount<1||amount>100000000) fail(400,"Enter a valid offer amount.");
      const id = crypto.randomUUID();
      await q("INSERT INTO offers(id,post_id,user_id,amount,deadline,message,created_at) VALUES(?,?,?,?,?,?,?)")
        .run(id,p.id,userId,amount,String(body.deadline||""),String(body.message||""),now());
      await addNotification(p.user_id,"offers","offers:"+p.id,{actorId:userId,actorName:me.name,postId:p.id,projectTitle:p.title,text:"submitted an offer on your project"});
      return json(res,201,{state:await stateFor(userId)});
    }
    if (parts[0] === "api" && parts[1] === "posts" && parts[3] === "offers" && parts[5] === "reject" && method === "POST") {
      const p = await requirePostOwner(userId,parts[2]);
      const offer = await q("SELECT o.user_id FROM offers o WHERE o.post_id=? AND o.user_id=?").get(p.id,parts[4]);
      if (!offer) fail(404,"Offer not found.");
      await q("DELETE FROM offers WHERE post_id=? AND user_id=?").run(p.id,parts[4]);
      await addNotification(offer.user_id,"project_activity","offer-rejected:"+p.id+":"+offer.user_id,{actorId:userId,actorName:me.name,postId:p.id,projectTitle:p.title,text:"Your offer was not selected by the client"});
      if (!await q("SELECT id FROM offers WHERE post_id=?").get(p.id)) await q("DELETE FROM notifications WHERE recipient_id=? AND group_key=?").run(userId,"offers:"+p.id);
      return json(res,200,{state:await stateFor(userId)});
    }
    if (parts[0] === "api" && parts[1] === "posts" && parts[3] === "offers" && parts[5] === "select" && method === "POST") {
      const p = await requirePostOwner(userId,parts[2]);
      if (await q("SELECT id FROM deals WHERE post_id=? AND rejected=0").get(p.id)) fail(409,"A freelancer is already selected.");
      const chosen = await q("SELECT o.*,u.name FROM offers o JOIN users u ON u.id=o.user_id WHERE o.post_id=? AND o.user_id=?").get(p.id,parts[4]);
      if (!chosen) fail(404,"Offer not found.");
      const other = await q("SELECT o.user_id AS userId,u.name,o.amount,o.deadline,o.message,o.created_at AS created FROM offers o JOIN users u ON u.id=o.user_id WHERE o.post_id=? AND o.user_id<>?").all(p.id,chosen.user_id);
      const dealId = crypto.randomUUID(), offer = {userId:chosen.user_id,name:chosen.name,amount:chosen.amount,deadline:chosen.deadline,message:chosen.message,created:chosen.created_at};
      await transaction(async () => {
        await q("INSERT INTO deals(id,post_id,client_id,freelancer_id,offer_json,other_offers_json,client_confirmed,freelancer_confirmed,stage,created_at) VALUES(?,?,?,?,?,?,1,0,-1,?)")
          .run(dealId,p.id,userId,chosen.user_id,JSON.stringify(offer),JSON.stringify(other),now());
        await q("DELETE FROM offers WHERE post_id=?").run(p.id);
        await q("DELETE FROM notifications WHERE recipient_id=? AND group_key=?").run(userId,"offers:"+p.id);
        await event(dealId,"Client confirmed the selected offer",userId,me.name);
        await addNotification(chosen.user_id,"deal_confirmation","deal:"+dealId,{actorId:userId,actorName:me.name,dealId,postId:p.id,projectTitle:p.title,text:"Your offer was selected. Please confirm the deal."});
      });
      return json(res,201,{state:await stateFor(userId)});
    }
    if (parts[0] === "api" && parts[1] === "deals" && parts[3] === "confirm" && method === "POST") {
      const d = await dealRow(userId,parts[2]);
      if (userId !== d.freelancer_id || !d.client_confirmed || d.freelancer_confirmed || d.rejected) fail(403,"This deal cannot be confirmed by this account.");
      await transaction(async () => { await q("UPDATE deals SET freelancer_confirmed=1,stage=CASE WHEN stage<0 THEN 0 ELSE stage END,started_at=COALESCE(started_at,?) WHERE id=?").run(now(),d.id); await event(d.id,"Freelancer confirmed the deal",userId,me.name,0); });
      return json(res,200,{state:await stateFor(userId)});
    }
    if (parts[0] === "api" && parts[1] === "deals" && parts[3] === "reject" && method === "POST") {
      const d = await dealRow(userId,parts[2]); if (userId!==d.freelancer_id || d.freelancer_confirmed || d.rejected) fail(403,"This deal cannot be rejected.");
      await transaction(async () => {
        await q("UPDATE deals SET rejected=1,rejected_by=?,rejected_at=? WHERE id=?").run(userId,now(),d.id);
        const post = await q("SELECT * FROM posts WHERE id=?").get(d.post_id);
        for (const o of JSON.parse(d.other_offers_json||"[]")) await q("INSERT OR IGNORE INTO offers(id,post_id,user_id,amount,deadline,message,created_at) VALUES(?,?,?,?,?,?,?)").run(crypto.randomUUID(),post.id,o.userId,o.amount,o.deadline,o.message||"",o.created||now());
        await event(d.id,"Freelancer declined the deal",userId,me.name);
        await addNotification(d.client_id,"offers","offers:"+post.id,{actorId:userId,actorName:me.name,postId:post.id,projectTitle:post.title,text:"declined the selected deal"});
      });
      return json(res,200,{state:await stateFor(userId)});
    }
    if (parts[0] === "api" && parts[1] === "deals" && parts[3] === "checkpoint" && method === "POST") {
      const d = await dealRow(userId,parts[2]); const next=Number(body.stage);
      if (userId!==d.freelancer_id || !d.client_confirmed || !d.freelancer_confirmed || d.rejected || d.stage>=5) fail(403,"This checkpoint cannot be updated.");
      if (!(next===d.stage+1 || (d.stage===4 && next===1)) || next<0 || next>5) fail(400,"Checkpoints must move in order.");
      await q("UPDATE deals SET stage=? WHERE id=?").run(next,d.id); await event(d.id,"Checkpoint updated",userId,me.name,next);
      return json(res,200,{state:await stateFor(userId)});
    }
    if (parts[0] === "api" && parts[1] === "deals" && parts[3] === "received" && method === "POST") {
      const d = await dealRow(userId,parts[2]); if (userId!==d.client_id || d.stage!==5 || d.rejected) fail(403,"This project is not ready to be marked received.");
      await q("UPDATE deals SET stage=6,received_at=? WHERE id=?").run(now(),d.id); await event(d.id,"Project received",userId,me.name,6);
      const p=await q("SELECT title FROM posts WHERE id=?").get(d.post_id);
      await addNotification(d.freelancer_id,"project_activity","project-received:"+d.id,{actorId:userId,actorName:me.name,dealId:d.id,postId:d.post_id,projectTitle:p?.title,text:"confirmed receipt of the delivered project"});
      return json(res,200,{state:await stateFor(userId)});
    }
    if (parts[0] === "api" && parts[1] === "deals" && parts[3] === "reviews" && method === "POST") {
      const d = await dealRow(userId,parts[2]); if (d.stage!==6 || d.rejected) fail(409,"Reviews are available after project completion.");
      const target=userId===d.client_id?d.freelancer_id:d.client_id, rating=Number(body.rating), text=String(body.text||"").trim();
      if (!Number.isInteger(rating)||rating<1||rating>5||!text) fail(400,"Enter a rating and review.");
      await q("INSERT INTO reviews(id,deal_id,from_user_id,to_user_id,rating,text,created_at) VALUES(?,?,?,?,?,?,?)").run(crypto.randomUUID(),d.id,userId,target,rating,text,now());
      await addNotification(target,"review","review:"+d.id+":"+userId,{actorId:userId,actorName:me.name,dealId:d.id,projectTitle:(await q("SELECT title FROM posts WHERE id=?").get(d.post_id))?.title,text:"left you a project review"});
      return json(res,201,{state:await stateFor(userId)});
    }
    if (parts[0] === "api" && parts[1] === "users" && parts[3] === "follow" && method === "POST") {
      const target=parts[2]; if (target===userId || !await q("SELECT id FROM users WHERE id=?").get(target)) fail(404,"Profile not found.");
      const exists=await q("SELECT 1 FROM follows WHERE follower_id=? AND followed_id=?").get(userId,target);
      if (exists) await q("DELETE FROM follows WHERE follower_id=? AND followed_id=?").run(userId,target);
      else { await q("INSERT INTO follows(follower_id,followed_id,created_at) VALUES(?,?,?)").run(userId,target,now()); await addNotification(target,"follow","follow:"+userId,{actorId:userId,actorName:me.name,text:me.name+" started following you"}); }
      return json(res,200,{state:await stateFor(userId)});
    }
    if (parts[0] === "api" && parts[1] === "message-requests" && parts.length===2 && method==="POST") {
      const toId=String(body.toId||""); const text=String(body.message||"").trim();
      if (toId===userId || !await q("SELECT id FROM users WHERE id=?").get(toId) || text.length<2) fail(400,"Choose a member and enter a message.");
      if (await q("SELECT id FROM message_requests WHERE from_id=? AND to_id=? AND status='pending'").get(userId,toId)) fail(409,"You already have a pending request with this person.");
      const id=crypto.randomUUID(), postId=body.postId||null;
      await q("INSERT INTO message_requests(id,from_id,to_id,post_id,message,status,created_at) VALUES(?,?,?,?,?,'pending',?)").run(id,userId,toId,postId,text,now());
      await addNotification(toId,"message_request","message-request:"+id,{actorId:userId,actorName:me.name,requestId:id,text:"sent you a message request"});
      return json(res,201,{state:await stateFor(userId)});
    }
    if (parts[0] === "api" && parts[1] === "message-requests" && parts.length===4 && ["accept","decline"].includes(parts[3]) && method==="POST") {
      const r=await q("SELECT * FROM message_requests WHERE id=?").get(parts[2]); if (!r || r.to_id!==userId || r.status!=="pending") fail(404,"Pending request not found.");
      if (parts[3]==="decline") await q("UPDATE message_requests SET status='declined' WHERE id=?").run(r.id);
      else {
        const conv=crypto.randomUUID();
        await transaction(async () => {
          await q("INSERT INTO conversations(id,created_at) VALUES(?,?)").run(conv,now());
          await q("INSERT INTO conversation_members(conversation_id,user_id) VALUES(?,?),(?,?)").run(conv,r.from_id,conv,r.to_id);
          await q("INSERT INTO messages(id,conversation_id,from_id,text,created_at) VALUES(?,?,?,?,?)").run(crypto.randomUUID(),conv,r.from_id,r.message,r.created_at);
          await q("UPDATE message_requests SET status='accepted',conversation_id=? WHERE id=?").run(conv,r.id);
          await q("DELETE FROM notifications WHERE recipient_id=? AND group_key=?").run(userId,"message-request:"+r.id);
        });
      }
      return json(res,200,{state:await stateFor(userId)});
    }
    if (parts[0] === "api" && parts[1] === "conversations" && parts[3] === "messages" && method==="POST") {
      const conv=parts[2];
      if (!await q("SELECT 1 FROM conversation_members WHERE conversation_id=? AND user_id=?").get(conv,userId)) fail(403,"This conversation is not yours.");
      const text=String(body.text||"").trim(); if(!text) fail(400,"Message cannot be empty.");
      await q("INSERT INTO messages(id,conversation_id,from_id,text,created_at) VALUES(?,?,?,?,?)").run(crypto.randomUUID(),conv,userId,text,now());
      return json(res,201,{state:await stateFor(userId)});
    }
    if (parts[0] === "api" && parts[1] === "notifications" && parts[2] === "read" && method==="POST") {
      await q("UPDATE notifications SET is_read=1 WHERE recipient_id=?").run(userId);
      return json(res,200,{state:await stateFor(userId)});
    }
    if (parts[0] === "api" && parts[1] === "account" && parts[2] === "reset" && method==="POST") {
      await transaction(async () => {
        await q("DELETE FROM users WHERE id=?").run(userId);
        await q("DELETE FROM sessions WHERE user_id=?").run(userId);
      });
      return json(res,200,{state:await stateFor(null)},cookieHeader("",true));
    }
    fail(404,"API route not found.");
  } catch (e) {
    if (e.status) return json(res,e.status,{error:e.message});
    if (e.code === "23505" || String(e.message||"").includes("UNIQUE constraint failed")) return json(res,409,{error:"That item already exists."});
    console.error(e);
    return json(res,500,{error:"The server could not complete that request."});
  }
}
let localQueue = Promise.resolve();
export async function handle(req, res) {
  await initDb();
  if (isHosted) return dispatch(req, res);
  const previous = localQueue;
  let release;
  localQueue = new Promise(resolve => { release = resolve; });
  await previous;
  try { return await dispatch(req, res); }
  finally { release(); }
}
if (!process.env.VERCEL) {
  const server = http.createServer(async (req,res) => {
    if ((req.url || "").startsWith("/api/")) return handle(req,res).catch(e => { console.error(e); json(res,500,{error:"Unexpected server error."}); });
    const file = path.join(ROOT, "index.html");
    if ((req.method==="GET" || req.method==="HEAD") && (req.url==="/" || req.url==="/index.html")) {
      res.writeHead(200,{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"});
      if (req.method==="HEAD") return res.end();
      return fs.createReadStream(file).pipe(res);
    }
    res.writeHead(404,{"Content-Type":"text/plain; charset=utf-8"}); res.end("Not found");
  });
  server.listen(PORT, HOST, () => console.log("BriefReady API listening on "+HOST+":"+PORT));
  const shutdown = () => server.close(() => closeDb().finally(() => process.exit(0)));
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
