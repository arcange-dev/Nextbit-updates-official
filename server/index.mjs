import {sendWelcome, maybeSendWeeklyDigest } from "./mailer.mjs";
import express from "express";import cors from "cors";import helmet from "helmet";import morgan from "morgan";import rateLimit from "express-rate-limit";import dotenv from "dotenv";import bcrypt from "bcryptjs";import jwt from "jsonwebtoken";import path from "node:path";
import fs from "node:fs";import{randomUUID}from"node:crypto";import{fileURLToPath}from"node:url";import{z}from"zod";import{initDb,hasDatabase,q,verifyDatabaseConnection,databaseInfo}from"./db.mjs";import{getTrending,syncTrendingToDb,syncNewsSourcesToDb}from"./news.mjs";dotenv.config();
const app=express();const PORT=Number(process.env.PORT||10000);const __prod=process.env.NODE_ENV==="production";
let JWT_SECRET=process.env.JWT_SECRET||"";
if(!JWT_SECRET||JWT_SECRET==="dev-only-change-me"){if(__prod){JWT_SECRET=[...globalThis.crypto.getRandomValues(new Uint8Array(48))].map(b=>b.toString(16).padStart(2,"0")).join("");console.warn("[NextBit][SECURITY] JWT_SECRET is not configured. A random secret was generated for this process; admin sessions will not survive restarts. Set a strong JWT_SECRET in Render.");}else{JWT_SECRET="dev-only-change-me";}};const __dirname=path.dirname(fileURLToPath(import.meta.url));const root=path.resolve(__dirname,"..");const dist=path.join(root,"dist");
app.set("trust proxy",1);app.use(helmet({contentSecurityPolicy:false,crossOriginEmbedderPolicy:false}));const __corsAllowed=(process.env.CORS_ORIGIN||"").split(",").map(x=>x.trim()).filter(Boolean);app.use(cors(__corsAllowed.length?{origin:__corsAllowed,credentials:true}:{}));app.use(express.json({limit:"20mb"}));app.use(morgan("combined"));app.use("/api",rateLimit({windowMs:15*60*1000,limit:180,standardHeaders:"draft-7",legacyHeaders:false}));
const auth=async(req,res,next)=>{try{const h=req.headers.authorization;if(!h?.startsWith("Bearer "))return res.status(401).json({error:"Authentication required"});const token=h.slice(7);req.user=jwt.verify(token,JWT_SECRET);next()}catch{return res.status(401).json({error:"Invalid or expired token"})}};
const requireAdmin=(req,res,next)=>req.user?.role==="admin"?next():res.status(403).json({error:"Admin access required"});
const requireStaff=(req,res,next)=>(req.user?.role==="admin"||req.user?.role==="writer")?next():res.status(403).json({ok:false,error:"Staff access required"});
const syncArticleTags=async(articleId,tagNames)=>{
  await q("DELETE FROM article_tags WHERE article_id=$1",[articleId]);
  for(const raw of tagNames.slice(0,10)){
    const name=String(raw).trim().toLowerCase();
    if(name.length<2)continue;
    const id=name.replace(/[^a-z0-9]+/g,"-").replace(/^-|-$/g,"");
    if(!id)continue;
    await q("INSERT INTO tags(id,name) VALUES($1,$2) ON CONFLICT DO NOTHING",[id,name]);
    await q("INSERT INTO article_tags(article_id,tag_id) VALUES($1,$2) ON CONFLICT DO NOTHING",[articleId,id]);
  }
};
const articleSchema=z.object({slug:z.string().min(3).max(180),category:z.string().min(2).max(80),title:z.string().min(5).max(220),summary:z.string().min(10).max(1000),body:z.string().max(30000).default(""),image_url:z.string().url().max(1000).optional().or(z.literal("")),source_url:z.string().url().max(1000).optional().or(z.literal("")),author:z.string().min(2).max(120).default("NextBit Desk"),status:z.enum(["draft","review","fact_check","verified","published","archived"]).default("draft"),verified:z.boolean().default(false),tags:z.array(z.string().trim().min(2).max(40)).max(10).default([])});
const respond=(res,data,status=200)=>res.status(status).json({ok:true,data});const regSchema=z.object({name:z.string().min(2).max(80),email:z.string().email().max(160),password:z.string().min(8).max(128)});const emailSchema=z.object({email:z.string().email().max(160)});
// RSS feed of NextBit Desk editorial stories.
// oversized uploads get a clear, actionable message instead of a generic 500
app.use((err, _req, res, _next) => {
  if (err?.type === "entity.too.large") return res.status(413).json({ ok: false, error: "That upload is too large. Images must be 10 MB or smaller." });
  return res.status(500).json({ ok: false, error: "Internal server error" });
});
app.get("/sitemap.xml",async(req,res)=>{try{const base=(process.env.SITE_URL||`${req.protocol}://${req.get("host")}`).replace(/\/$/,"");let items=[];if(hasDatabase()){try{items=(await q("SELECT slug,id,published_at FROM articles WHERE status='published' ORDER BY published_at DESC NULLS LAST LIMIT 5000")).rows}catch(error){console.warn("[NextBit] sitemap article query failed",error?.message||error)}}const escXml=(v)=>String(v||"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&apos;");const urls=[{loc:base+"/",lastmod:new Date().toISOString()},...items.map(a=>({loc:base+"/article/"+encodeURIComponent(a.slug||a.id),lastmod:a.published_at?new Date(a.published_at).toISOString():undefined})),{loc:base+"/feed.xml"}];const xml='<?xml version="1.0" encoding="UTF-8"?>'+`<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map(u=>`<url><loc>${escXml(u.loc)}</loc>${u.lastmod?`<lastmod>${escXml(u.lastmod)}</lastmod>`:""}</url>`).join("")}</urlset>`;return res.status(200).type("application/xml; charset=utf-8").send(xml)}catch(error){console.error("[NextBit] sitemap generation failed",error);return res.status(500).type("text/plain").send("Sitemap unavailable")}});
app.get("/feed.xml",async(_req,res)=>{try{const SITE=process.env.SITE_URL||"https://nextbit-updates-r6k2.onrender.com";let items=[];if(hasDatabase()){try{items=(await q("SELECT id,slug,title,summary,category,author,published_at FROM articles WHERE status='published' ORDER BY published_at DESC NULLS LAST LIMIT 30")).rows}catch{items=[]}}const esc=(x)=>String(x||"").replace(/[<>&'"]/g,c=>({"<":"&lt;",">":"&gt;","&":"&amp;","'":"&apos;","\"":"&quot;"}[c]));const xml=`<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>NextBit Updates — Technology Intelligence</title><link>${SITE}</link><description>Verified technology news, global ICT roadmaps and real-world projects.</description><language>en</language>${items.map(a=>`<item><title>${esc(a.title)}</title><link>${SITE}/#/article/${a.id}</link><guid isPermaLink="false">${a.id}</guid><pubDate>${a.published_at?new Date(a.published_at).toUTCString():""}</pubDate><description>${esc(a.summary)}</description><category>${esc(a.category)}</category></item>`).join("")}</channel></rss>`;res.set("content-type","application/rss+xml; charset=utf-8");res.set("cache-control","public, max-age=600");return res.send(xml)}catch(error){console.error(error);return res.status(500).send("<?xml version=\"1.0\"?><rss version=\"2.0\"><channel><title>NextBit Updates</title></channel></rss>")}});
app.get("/api/health",async(_req,res)=>{let database={status:"disabled",info:databaseInfo()};if(hasDatabase()){const check=await verifyDatabaseConnection({retries:1});database={status:check.ok?"ok":"error",error:check.ok?undefined:check.error,info:check.info}}return res.status(database.status==="error"?503:200).json({ok:database.status!=="error",service:"nextbit-updates-api",database,time:new Date().toISOString()})});
app.get("/api/trending",async(req,res)=>{try{const topic=String(req.query.topic||"all");const limit=Math.min(100,Math.max(1,Number(req.query.limit)||60));const refresh=String(req.query.refresh||"") === "1";const data=await getTrending({topic,limit,refresh});if(hasDatabase()&&data.items?.length)await syncTrendingToDb(data.items);return respond(res,data)}catch(e){console.error("trending",e);return res.status(502).json({ok:false,error:"News feeds are temporarily unavailable"})}});

app.get("/api/articles/:idOrSlug",async(req,res)=>{if(!hasDatabase())return res.status(503).json({ok:false,error:"The database is offline. Restore Supabase, then try again."});const key=req.params.idOrSlug;const r=await q("SELECT id,slug,category,title,summary,body,image_url,source_url,author,verified,published_at FROM articles WHERE status='published' AND (id=$1 OR slug=$1) LIMIT 1",[key]);if(!r.rowCount)return res.status(404).json({ok:false,error:"Article not found"});return respond(res,r.rows[0])});
// GET /api/articles -> filterable, paginated article feed.
// Query: q (search), category, tag, sort (new|old|az), page, limit.
// Without `page` it returns a plain array for backwards compatibility.
app.get("/api/articles",async(req,res)=>{
  if(!hasDatabase())return res.status(503).json({ok:false,error:"The database is offline. Restore Supabase, then try again."});
  const qv=String(req.query.q||"").trim().slice(0,120);
  const cat=String(req.query.category||"").trim().slice(0,80);
  const tag=String(req.query.tag||"").trim().slice(0,80);
  const sort=req.query.sort==="old"?"ASC":req.query.sort==="az"?"az":"DESC";
  const page=Number(req.query.page)>0?Math.max(1,Math.floor(Number(req.query.page))):0;
  const limit=Math.min(50,Math.max(1,Number(req.query.limit)||12));
  const where=`status='published' AND ($1='' OR category=$1) AND ($2='' OR title ILIKE '%'||$2||'%' OR summary ILIKE '%'||$2||'%')`;
  const params=[cat,qv];
  let join="";
  if(tag){params.push(tag);join=`JOIN article_tags at_ ON at_.article_id=articles.id AND at_.tag_id=$${params.length}`}
  const order=sort==="az"?"title ASC":"published_at "+(sort==="ASC"?"ASC":"DESC")+" NULLS LAST";
  const select=`SELECT id,slug,category,title,summary,image_url,verified,published_at,source_url,author FROM articles ${join} WHERE ${where}`;
  if(!page){const r=await q(select+` ORDER BY ${order} LIMIT 100`,params);return respond(res,r.rows)}
  const total=(await q(`SELECT COUNT(*)::int AS c FROM articles ${join} WHERE ${where}`,params)).rows[0].c;
  const r=await q(select+` ORDER BY ${order} LIMIT ${limit} OFFSET ${(page-1)*limit}`,params);
  return respond(res,{items:r.rows,total,page,pages:Math.max(1,Math.ceil(total/limit))});
});
app.get("/api/roadmaps",async(req,res)=>{if(!hasDatabase())return res.status(503).json({ok:false,error:"The database is offline. Restore Supabase, then try again."});const g=String(req.query.group||"");const r=await q("SELECT id,title,group_name AS group,description,stages FROM roadmaps WHERE ($1='' OR group_name=$1) ORDER BY group_name,title",[g]);return respond(res,r.rows)});
app.get("/api/roadmaps/:id",async(req,res)=>{if(!hasDatabase())return res.status(503).json({ok:false,error:"The database is offline. Restore Supabase, then try again."});const r=await q("SELECT id,title,group_name AS group,description,stages FROM roadmaps WHERE id=$1",[req.params.id]);if(!r.rowCount)return res.status(404).json({ok:false,error:"Roadmap not found"});return respond(res,r.rows[0])});
app.get("/api/projects",async(_req,res)=>{if(!hasDatabase())return res.status(503).json({ok:false,error:"The database is offline. Restore Supabase, then try again."});const r=await q("SELECT id,title,tech,level,duration,parts,image_url FROM projects ORDER BY created_at DESC");return respond(res,r.rows)});
app.get("/api/search",async(req,res)=>{if(!hasDatabase())return res.status(503).json({ok:false,error:"The database is offline. Restore Supabase, then try again."});const term=String(req.query.q||"").trim();if(!term)return respond(res,{articles:[],roadmaps:[],projects:[]});const like=`%${term.replace(/[%_]/g,m=>"\\$&")}%`;const[articles,roadmaps,projects]=await Promise.all([q("SELECT id,title,category,summary,image_url,source_url,author,published_at FROM articles WHERE status='published' AND (title ILIKE $1 OR summary ILIKE $1) LIMIT 20",[like]),q("SELECT id,title,group_name AS group,description FROM roadmaps WHERE title ILIKE $1 OR description ILIKE $1 LIMIT 20",[like]),q("SELECT id,title,tech,parts FROM projects WHERE title ILIKE $1 OR parts ILIKE $1 LIMIT 20",[like])]);return respond(res,{articles:articles.rows,roadmaps:roadmaps.rows,projects:projects.rows})});

/* ===== Admin-only sign-in =====
   The site has exactly one account: the administrator. No public registration,
   no social login, no password reset. The password is stored ONLY as a bcrypt
   hash (never plaintext) and verification does not need the database, so the
   admin panel stays reachable even if Postgres is down. Brute force is limited
   by a per-IP attempt window. */
const ADMIN_USERNAME=(process.env.ADMIN_EMAIL||process.env.ADMIN_USERNAME||"nextbitupdatesadmin").trim().toLowerCase();
/* Prefer ADMIN_PASSWORD when set so changing the Render password cannot be silently overridden by a stale hash.
   Otherwise accept ADMIN_PASSWORD_HASH (bcrypt). No public production fallback is permitted. */
let ADMIN_PASSWORD_HASH="";
if(process.env.ADMIN_PASSWORD)ADMIN_PASSWORD_HASH=await bcrypt.hash(process.env.ADMIN_PASSWORD,12);
else if(process.env.ADMIN_PASSWORD_HASH)ADMIN_PASSWORD_HASH=process.env.ADMIN_PASSWORD_HASH;
else ADMIN_PASSWORD_HASH=__prod?"":bcrypt.hashSync("nextbit-admin-dev",10);
const loginAttempts=new Map();
const loginLimited=(ip)=>{const now=Date.now();const w=(loginAttempts.get(ip)||[]).filter(t=>now-t<15*60*1000);loginAttempts.set(ip,w);return w.length>=8};
const loginFailed=(ip)=>{const w=loginAttempts.get(ip)||[];w.push(Date.now());loginAttempts.set(ip,w)};
app.post("/api/auth/login",async(req,res)=>{
  const ip=req.ip||req.headers["x-forwarded-for"]||"x";
  if(loginLimited(ip))return res.status(429).json({ok:false,error:"Too many attempts. Try again in 15 minutes."});
  const p=z.object({username:z.string().trim().min(1).max(80),password:z.string().min(1).max(200)}).safeParse(req.body);
  if(!p.success)return res.status(400).json({ok:false,error:"Enter your username and password."});
  if(!ADMIN_PASSWORD_HASH)return res.status(503).json({ok:false,error:"Admin login is disabled: no administrator credential is configured. Set ADMIN_PASSWORD (or ADMIN_PASSWORD_HASH) in the Render environment, then try again."});
  // 1) Environment administrator
  if(p.data.username.toLowerCase()===ADMIN_USERNAME&&ADMIN_PASSWORD_HASH){
    const passOk=await bcrypt.compare(p.data.password,ADMIN_PASSWORD_HASH);
    if(passOk){
      const user={id:0,name:"NextBit Admin",email:ADMIN_USERNAME,role:"admin",status:"active"};
      const token=jwt.sign(user,JWT_SECRET,{expiresIn:"7d"});
      return respond(res,{user,token});
    }
  }
  // 2) Staff accounts in the users table (news writers created by the admin)
  if(hasDatabase()){
    try{
      const row=(await q("SELECT id,name,email,password_hash,role,status FROM users WHERE LOWER(email)=LOWER($1) LIMIT 1",[p.data.username])).rows[0];
      if(row&&row.status==="active"&&(row.role==="admin"||row.role==="writer")){
        const passOk=await bcrypt.compare(p.data.password,row.password_hash);
        if(passOk){
          await q("UPDATE users SET last_login_at=NOW() WHERE id=$1",[row.id]);
          const user={id:row.id,name:row.name,email:row.email,role:row.role,status:row.status};
          const token=jwt.sign(user,JWT_SECRET,{expiresIn:"7d"});
          return respond(res,{user,token});
        }
      }
    }catch(e){console.error("login lookup",e?.message)}
  }
  loginFailed(ip);return res.status(401).json({ok:false,error:"Invalid username or password."});
});
app.get("/api/auth/me",auth,(req,res)=>{
  const u=req.user||{};
  if(u.role!=="admin"&&u.role!=="writer")return res.status(403).json({ok:false,error:"Staff access only"});
  return respond(res,{id:u.id??0,name:u.name||"NextBit Admin",email:u.email||ADMIN_USERNAME,role:u.role,status:u.status||"active"});
});
// ---- News writers (admin-managed staff accounts) ----
app.post("/api/admin/writers",auth,requireAdmin,async(req,res)=>{
  if(!hasDatabase())return res.status(503).json({ok:false,error:"The database is offline."});
  const p=z.object({name:z.string().trim().min(2).max(80),email:z.string().trim().email().max(160),password:z.string().min(8).max(200)}).safeParse(req.body);
  if(!p.success)return res.status(400).json({ok:false,error:"Enter a name, a valid email and a password of at least 8 characters."});
  try{
    const hash=await bcrypt.hash(p.data.password,10);
    const row=(await q("INSERT INTO users (name,email,password_hash,role,status) VALUES ($1,$2,$3,'writer','active') RETURNING id,name,email,role,status",[p.data.name,p.data.email.toLowerCase(),hash])).rows[0];
    return respond(res,row);
  }catch(e){
    if(String(e.message).includes("duplicate"))return res.status(409).json({ok:false,error:"An account with that email already exists."});
    return res.status(500).json({ok:false,error:"Could not create the writer account."});
  }
});
app.get("/api/admin/writers",auth,requireAdmin,async(_req,res)=>{
  if(!hasDatabase())return res.status(503).json({ok:false,error:"The database is offline."});
  const rows=(await q("SELECT id,name,email,role,status,last_login_at,created_at FROM users WHERE role='writer' ORDER BY created_at DESC")).rows;
  return respond(res,rows);
});
app.delete("/api/admin/writers/:id",auth,requireAdmin,async(req,res)=>{
  if(!hasDatabase())return res.status(503).json({ok:false,error:"The database is offline."});
  await q("DELETE FROM users WHERE id=$1 AND role='writer'",[req.params.id]);
  return respond(res,{deleted:true});
});
app.get("/api/writer/articles",auth,requireStaff,async(req,res)=>{
  if(!hasDatabase())return respond(res,[]);
  const rows=(await q("SELECT id,slug,category,title,summary,status,published_at,created_at,image_url FROM articles WHERE author=$1 ORDER BY created_at DESC LIMIT 100",[req.user?.name||""])).rows;
  return respond(res,rows);
});

app.get("/api/admin/overview",auth,requireAdmin,async(_req,res)=>{if(!hasDatabase())return res.status(503).json({ok:false,error:"The database is offline. Restore Supabase, then try again."});const[articles,users,subscribers,contacts,events,comments,bookmarks,recent]=await Promise.all([q("SELECT COUNT(*)::int AS count,COUNT(*) FILTER(WHERE status='published')::int AS published,COUNT(*) FILTER(WHERE status='draft')::int AS drafts FROM articles"),q("SELECT COUNT(*)::int AS count FROM users"),q("SELECT COUNT(*)::int AS count FROM newsletter_subscribers"),q("SELECT COUNT(*)::int AS count FROM contact_messages WHERE status='new'"),q("SELECT COUNT(*)::int AS count FROM analytics_events"),q("SELECT COUNT(*)::int AS count FROM comments WHERE hidden=FALSE"),q("SELECT COUNT(*)::int AS count FROM bookmarks"),q("SELECT c.id,c.body,c.author_name,c.created_at,a.title AS article_title FROM comments c LEFT JOIN articles a ON a.id=c.article_id ORDER BY c.created_at DESC LIMIT 5")]);return respond(res,{articles:articles.rows[0],users:users.rows[0].count,subscribers:subscribers.rows[0].count,newContacts:contacts.rows[0].count,events:events.rows[0].count,comments:comments.rows[0].count,bookmarks:bookmarks.rows[0].count,recentComments:recent.rows})});
app.get("/api/admin/articles",auth,requireAdmin,async(_req,res)=>{if(!hasDatabase())return res.status(503).json({ok:false,error:"The database is offline. Restore Supabase, then try again."});const r=await q("SELECT a.id,a.slug,a.category,a.title,a.summary,a.body,a.image_url,a.source_url,a.author,a.status,a.verified,a.published_at,a.created_at,COALESCE((SELECT array_agg(t.name ORDER BY t.name) FROM article_tags at JOIN tags t ON t.id=at.tag_id WHERE at.article_id=a.id),'{}') AS tags FROM articles a ORDER BY a.created_at DESC LIMIT 200");return respond(res,r.rows)});
const extractOgImage=async(url)=>{const c=new AbortController();const t=setTimeout(()=>c.abort(),9000);try{const resp=await fetch(String(url),{signal:c.signal,headers:{"user-agent":"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36",accept:"text/html"},redirect:"follow"});if(!resp.ok)return null;const html=(await resp.text()).slice(0,400000);const m=html.match(/<meta[^>]+property=["\']og:image["\'][^>]+content=["\']([^"\']+)["\']/i)||html.match(/<meta[^>]+content=["\']([^"\']+)["\'][^>]+property=["\']og:image["\']/i)||html.match(/<meta[^>]+name=["\']twitter:image["\'][^>]+content=["\']([^"\']+)["\']/i)||html.match(/<img[^>]+src=["\']([^"\']+)["\']/i);if(!m)return null;try{return new URL(m[1],String(url)).href}catch{return m[1]}}catch{return null}finally{clearTimeout(t)}};
app.post("/api/admin/articles",auth,requireStaff,async(req,res)=>{if(!hasDatabase())return res.status(503).json({ok:false,error:"The database is offline. Restore Supabase, then try again."});const p=articleSchema.safeParse(req.body);if(!p.success)return res.status(400).json({ok:false,error:"Invalid article payload"});const a=p.data;if(req.user&&req.user.role==="writer"&&req.user.name)a.author=req.user.name;const id=randomUUID();let img=a.image_url||null;if(!img&&a.source_url)img=await extractOgImage(a.source_url)||null;try{const r=await q("INSERT INTO articles(id,slug,category,title,summary,body,image_url,source_url,author,status,verified,published_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,CASE WHEN $10='published' THEN NOW() ELSE NULL END) RETURNING id,slug,category,title,summary,body,image_url,source_url,author,status,verified,published_at,created_at",[id,a.slug,a.category,a.title,a.summary,a.body,img,a.source_url||null,a.author,a.status,a.verified]);await syncArticleTags(id,a.tags);return respond(res,r.rows[0],201)}catch(e){if(e.code==="23505")return res.status(409).json({ok:false,error:"Article slug already exists"});throw e}});
app.put("/api/admin/articles/:id",auth,requireAdmin,async(req,res)=>{if(!hasDatabase())return res.status(503).json({ok:false,error:"The database is offline. Restore Supabase, then try again."});const p=articleSchema.safeParse(req.body);if(!p.success)return res.status(400).json({ok:false,error:"Invalid article payload"});const a=p.data;let img=a.image_url||null;if(!img&&a.source_url)img=await extractOgImage(a.source_url)||null;const r=await q("UPDATE articles SET slug=$1,category=$2,title=$3,summary=$4,body=$5,image_url=$6,source_url=$7,author=$8,status=$9,verified=$10,published_at=CASE WHEN $9='published' THEN COALESCE(published_at,NOW()) ELSE NULL END WHERE id=$11 RETURNING id,slug,category,title,summary,body,image_url,source_url,author,status,verified,published_at,created_at",[a.slug,a.category,a.title,a.summary,a.body,img,a.source_url||null,a.author,a.status,a.verified,req.params.id]);if(!r.rowCount)return res.status(404).json({ok:false,error:"Article not found"});await syncArticleTags(req.params.id,a.tags);return respond(res,r.rows[0])});
app.delete("/api/admin/articles/:id",auth,requireAdmin,async(req,res)=>{if(!hasDatabase())return res.status(503).json({ok:false,error:"The database is offline. Restore Supabase, then try again."});const r=await q("DELETE FROM articles WHERE id=$1 RETURNING id",[req.params.id]);if(!r.rowCount)return res.status(404).json({ok:false,error:"Article not found"});return respond(res,{deleted:true,id:req.params.id})});
app.get("/api/admin/users",auth,requireAdmin,async(_req,res)=>{if(!hasDatabase())return res.status(503).json({ok:false,error:"The database is offline. Restore Supabase, then try again."});const r=await q("SELECT id,name,email,role,status,last_login_at,created_at FROM users ORDER BY created_at DESC LIMIT 500");return respond(res,r.rows)});
app.patch("/api/admin/users/:id",auth,requireAdmin,async(req,res)=>{if(!hasDatabase())return res.status(503).json({ok:false,error:"The database is offline. Restore Supabase, then try again."});const p=z.object({role:z.enum(["user","editor","admin"]).optional(),status:z.enum(["active","suspended"]).optional()}).refine(x=>x.role||x.status);if(!p.safeParse(req.body).success)return res.status(400).json({ok:false,error:"Invalid user update"});const data=p.parse(req.body);const r=await q("UPDATE users SET role=COALESCE($1,role),status=COALESCE($2,status) WHERE id=$3 RETURNING id,name,email,role,status,last_login_at,created_at",[data.role||null,data.status||null,req.params.id]);if(!r.rowCount)return res.status(404).json({ok:false,error:"User not found"});await q("INSERT INTO admin_actions(admin_user_id,action,target_type,target_id,metadata) VALUES($1,$2,$3,$4,$5)",[req.user.id,"user.update","user",req.params.id,JSON.stringify(data)]);return respond(res,r.rows[0])});
app.get("/api/admin/contacts",auth,requireAdmin,async(_req,res)=>{if(!hasDatabase())return res.status(503).json({ok:false,error:"The database is offline. Restore Supabase, then try again."});const r=await q("SELECT id,name,email,message,status,created_at FROM contact_messages ORDER BY created_at DESC LIMIT 300");return respond(res,r.rows)});
app.patch("/api/admin/contacts/:id",auth,requireAdmin,async(req,res)=>{if(!hasDatabase())return res.status(503).json({ok:false,error:"The database is offline. Restore Supabase, then try again."});const p=z.object({status:z.enum(["new","in_progress","resolved","spam"])}).safeParse(req.body);if(!p.success)return res.status(400).json({ok:false,error:"Invalid contact status"});const r=await q("UPDATE contact_messages SET status=$1 WHERE id=$2 RETURNING id,name,email,message,status,created_at",[p.data.status,req.params.id]);if(!r.rowCount)return res.status(404).json({ok:false,error:"Contact not found"});return respond(res,r.rows[0])});
app.get("/api/admin/sources",auth,requireAdmin,async(_req,res)=>{if(!hasDatabase())return res.status(503).json({ok:false,error:"The database is offline. Restore Supabase, then try again."});const r=await q("SELECT id,name,url,reliability,verification_notes,created_at FROM sources ORDER BY created_at DESC");return respond(res,r.rows)});
app.post("/api/admin/sources",auth,requireAdmin,async(req,res)=>{if(!hasDatabase())return res.status(503).json({ok:false,error:"The database is offline. Restore Supabase, then try again."});const p=z.object({name:z.string().min(2).max(160),url:z.string().url().max(1000),reliability:z.enum(["trusted","review","unverified"]).default("unverified"),verification_notes:z.string().max(2000).optional()}).safeParse(req.body);if(!p.success)return res.status(400).json({ok:false,error:"Invalid source"});try{const r=await q("INSERT INTO sources(name,url,reliability,verification_notes) VALUES($1,$2,$3,$4) RETURNING id,name,url,reliability,verification_notes,created_at",[p.data.name,p.data.url,p.data.reliability,p.data.verification_notes||null]);return respond(res,r.rows[0],201)}catch(e){if(e.code==="23505")return res.status(409).json({ok:false,error:"Source URL already exists"});throw e}});
app.post("/api/admin/trending/refresh",auth,requireAdmin,async(_req,res)=>{try{const data=await getTrending({refresh:true,limit:100});const cached=hasDatabase()?await syncTrendingToDb(data.items||[]):0;return respond(res,{...data,cached})}catch(e){console.error("refresh trending",e);return res.status(502).json({ok:false,error:"Unable to refresh news feeds"})}});
app.get("/api/admin/activity",auth,requireAdmin,async(_req,res)=>{if(!hasDatabase())return res.status(503).json({ok:false,error:"The database is offline. Restore Supabase, then try again."});const r=await q("SELECT a.id,a.action,a.target_type,a.target_id,a.metadata,a.created_at,u.name AS admin_name FROM admin_actions a LEFT JOIN users u ON u.id=a.admin_user_id ORDER BY a.created_at DESC LIMIT 200");return respond(res,r.rows)});


app.get("/api/bookmarks",auth,requireAdmin,async(req,res)=>{if(!hasDatabase())return res.status(503).json({ok:false,error:"The database is offline. Restore Supabase, then try again."});const r=await q("SELECT a.id,a.slug,a.category,a.title,a.summary,a.image_url FROM bookmarks b JOIN articles a ON a.id=b.article_id WHERE b.user_id=$1 ORDER BY b.created_at DESC",[req.user.id]);return respond(res,r.rows)});
app.post("/api/bookmarks/:articleId",auth,requireAdmin,async(req,res)=>{if(!hasDatabase())return res.status(503).json({ok:false,error:"The database is offline. Restore Supabase, then try again."});const existing=await q("SELECT 1 FROM bookmarks WHERE user_id=$1 AND article_id=$2",[req.user.id,req.params.articleId]);if(existing.rowCount){await q("DELETE FROM bookmarks WHERE user_id=$1 AND article_id=$2",[req.user.id,req.params.articleId]);return respond(res,{saved:false})}await q("INSERT INTO bookmarks(user_id,article_id) VALUES($1,$2)",[req.user.id,req.params.articleId]);return respond(res,{saved:true},201)});
app.post("/api/newsletter/subscribe",async(req,res)=>{if(!hasDatabase())return res.status(503).json({ok:false,error:"The database is offline. Restore Supabase, then try again."});const p=emailSchema.safeParse(req.body);if(!p.success)return res.status(400).json({ok:false,error:"A valid email is required"});const ins=await q("INSERT INTO newsletter_subscribers(email) VALUES(LOWER($1)) ON CONFLICT(email) DO UPDATE SET unsubscribed=FALSE RETURNING (xmax = 0) AS fresh",[p.data.email]).catch(async()=>{await q("INSERT INTO newsletter_subscribers(email) VALUES(LOWER($1)) ON CONFLICT(email) DO NOTHING",[p.data.email]);return{rows:[{fresh:true}]}});const mail=await sendWelcome(p.data.email.toLowerCase());return respond(res,{subscribed:true,emailed:mail.ok,note:mail.ok?"A welcome email is on its way to your inbox.":"You are subscribed. Welcome emails are being enabled."})});
app.post("/api/contact",async(req,res)=>{if(!hasDatabase())return res.status(503).json({ok:false,error:"The database is offline. Restore Supabase, then try again."});const p=z.object({name:z.string().min(2).max(80),email:z.string().email().max(160),message:z.string().min(5).max(5000)}).safeParse(req.body);if(!p.success)return res.status(400).json({ok:false,error:"Name, valid email and message are required"});await q("INSERT INTO contact_messages(name,email,message) VALUES($1,$2,$3)",[p.data.name,p.data.email,p.data.message]);return respond(res,{received:true},201)});
app.post("/api/analytics/events",auth,async(req,res)=>{if(!hasDatabase())return res.status(503).json({ok:false,error:"The database is offline. Restore Supabase, then try again."});const p=z.object({eventName:z.string().min(1).max(100),path:z.string().max(500).optional(),metadata:z.record(z.string(),z.any()).optional()}).safeParse(req.body);if(!p.success)return res.status(400).json({ok:false,error:"Invalid analytics event"});await q("INSERT INTO analytics_events(user_id,event_name,path,metadata) VALUES($1,$2,$3,$4)",[req.user.id,p.data.eventName,p.data.path||null,p.data.metadata?JSON.stringify(p.data.metadata):null]);return respond(res,{accepted:true},201)});
/* ---- NextBit feature layer: AI proxy + dev-tools API ---- */
app.use("/api",(await import("./features.mjs")).default);
app.use("/api",(await import("./ai.mjs")).default);
app.use("/api",(await import("./llmstats.mjs")).default);
app.use("/api",(await import("./github.mjs")).default);
app.use("/api",(await import("./community.mjs")).default);
app.use("/api",(await import("./platform.mjs")).default);
app.use("/api",(await import("./mailer.mjs")).default);
app.use("/api",(await import("./settings.mjs")).default);
app.use("/api",(await import("./content.mjs")).default);
// OAuth (Google/GitHub) sign-in removed: the site is admin-only.
// Shareable article URLs with dynamic OpenGraph/Twitter meta.
// The SPA still uses hash routing; this non-hash URL exists for link previews.
const esc=(x)=>String(x||"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
app.get("/article/:idOrSlug",async(req,res,next)=>{
  try{
    if(!hasDatabase())return next();
    const r=await q("SELECT title,summary,image_url,slug,category,author FROM articles WHERE status='published' AND (id=$1 OR slug=$1) LIMIT 1",[req.params.idOrSlug]);
    if(!r.rowCount)return next();
    const a=r.rows[0];const base=`${req.protocol}://${req.get("host")}`;const url=`${base}/article/${a.slug||req.params.idOrSlug}`;
    let html=await fs.promises.readFile(path.join(dist,"index.html"),"utf8");
    const og=`<!--og:start-->\n<title>${esc(a.title)}</title>\n<meta property="og:title" content="${esc(a.title)}"/>\n<meta property="og:description" content="${esc(a.summary)}"/>\n<meta property="og:type" content="article"/>\n<meta property="og:url" content="${esc(url)}"/>\n<meta property="og:image" content="${esc(a.image_url||"")}"/>\n<meta name="twitter:card" content="summary_large_image"/>\n<meta name="twitter:title" content="${esc(a.title)}"/>\n<meta name="twitter:description" content="${esc(a.summary)}"/>\n<link rel="canonical" href="${esc(url)}"/>\n<!--og:end-->`;
    html=html.replace(/<!--og:start-->[\s\S]*?<!--og:end-->/,"").replace(/<title>[\s\S]*?<\/title>/,og);
    return res.type("html").send(html);
  }catch(e){console.error("[og]",e);next()}
});
// HTML is never cached (visitors and the admin always get the current build);
// hashed assets are immutable and cache for a year.
app.use(express.static(dist,{etag:true,maxAge:"1y",immutable:true,setHeaders:(res,p)=>{if(p.endsWith(".html")){res.setHeader("cache-control","no-cache");res.setHeader("expires","0")}}}));app.use((req,res,next)=>{if(req.path.startsWith("/api/"))return next();res.sendFile(path.join(dist,"index.html"))});app.use("/api",(req,res)=>res.status(404).json({ok:false,error:"API route not found"}));app.use((err,_req,res,_next)=>{console.error(err);if(err&&((err.code==="ENOTFOUND"||err.code==="ECONNREFUSED"||err.code==="ETIMEDOUT"||err.code==="ECIRCUITBREAKER"||err.code==="28P01"||/pooler\.supabase\.com|supabase\.com|password was rejected|password authentication failed|authentication failures/i.test(String(err.message))))){const authIssue=/password|authentication|28P01|ECIRCUITBREAKER/i.test(String(err.message));return res.status(503).json({ok:false,error:authIssue?"The database rejected its password, so this section cannot load or save. Update the database credential in Render (DATABASE_URL or SUPABASE_DB_PASSWORD), then try again.":"The database is offline. Restore Supabase, then try again."});}res.status(500).json({ok:false,error:"Internal server error"})});
setInterval(()=>{maybeSendWeeklyDigest()},30*60*1000);
// Weekly automatic refreshes: devices catalogue (Wikipedia clone) + GitHub best repos.
const PORT_FOR_SELF=process.env.PORT||10000;
const weeklyDevices=async()=>{try{const m=await import("./content.mjs");const out=await m.syncDevices();console.log("[NextBit] devices synced:",out.synced)}catch(e){console.error("[NextBit] devices sync failed:",e?.message)}};
const weeklyGithub=async()=>{try{const m=await import("./github.mjs");const out=await m.warmTrends();console.log("[NextBit] github best repos refreshed:",`${out.warmed}/${out.total} fields`)}catch(e){console.error("[NextBit] github refresh failed:",e?.message)}};
setTimeout(()=>{weeklyDevices();weeklyGithub()},120*1000);
setInterval(()=>{weeklyGithub()},6*60*60*1000);setInterval(()=>{weeklyDevices()},7*24*60*60*1000);setTimeout(()=>{maybeSendWeeklyDigest()},60*1000);
let dbReady=await initDb();
const syncSourceRegistry=async()=>{
  if(!dbReady)return;
  try{
    const registered=await syncNewsSourcesToDb();
    console.log(`[NextBit] news source registry synchronized: ${registered} sources.`);
  }catch(error){
    console.warn("[NextBit] news source registry sync failed:",error?.message||error);
  }
};
if(dbReady)await syncSourceRegistry();
setInterval(async()=>{
  if(!dbReady){
    try{
      dbReady=await initDb();
      if(dbReady)await syncSourceRegistry();
    }catch(error){
      console.error("[NextBit] database retry failed",error);
    }
  }
},60000);
app.listen(PORT,"0.0.0.0",()=>console.log(`[NextBit] listening on 0.0.0.0:${PORT}; database=${dbReady?"ready":"not-ready"}`));