import Parser from "rss-parser";import{createHash}from"node:crypto";import{hasDatabase,q}from"./db.mjs";

const parser=new Parser({timeout:12000,customFields:{item:[["media:content","media:content",{keepArray:false}],["media:thumbnail","media:thumbnail",{keepArray:false}]]}});
const GOOGLE=(q)=>`https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`;

const ACADEMY_SITEMAP_URL="https://academynews.genai.works/sitemap.xml";
const ACADEMY_CACHE_MS=30*60*1000;
let academyCache={at:0,items:[]};

const decodeXml=(value="")=>String(value).replace(/&amp;/g,"&").replace(/&quot;/g,'"').replace(/&#39;|&#x27;/gi,"'").replace(/&lt;/g,"<").replace(/&gt;/g,">");
const academyMeta=(html,key)=>{
  const tags=html.match(/<meta\b[^>]*>/gi)||[];
  for(const tag of tags){
    const property=tag.match(/\b(?:property|name)\s*=\s*["']([^"']+)["']/i)?.[1]||"";
    if(property.toLowerCase()!==key.toLowerCase())continue;
    return decodeXml(tag.match(/\bcontent\s*=\s*["']([^"']*)["']/i)?.[1]||"");
  }
  return "";
};
const academyCanonical=(html,fallback)=>{
  const tag=html.match(/<link\b[^>]*rel=["']canonical["'][^>]*>/i)?.[0]||"";
  const href=tag.match(/\bhref\s*=\s*["']([^"']+)["']/i)?.[1]||"";
  try{
    const url=new URL(decodeXml(href||fallback));
    if(url.hostname!=="academynews.genai.works"||!url.pathname.startsWith("/p/"))return fallback;
    return url.toString();
  }catch{return fallback}
};
async function fetchAcademyPost(entry){
  const response=await fetch(entry.url,{
    headers:{accept:"text/html,application/xhtml+xml","user-agent":"NextBitUpdates/1.0 (+https://nextbit-updates-r6k2.onrender.com/)"},
    signal:AbortSignal.timeout(12000)
  });
  if(!response.ok)throw new Error("GenAI Academy post returned HTTP "+response.status);
  const html=(await response.text()).slice(0,600000);
  const url=academyCanonical(html,entry.url);
  const title=(academyMeta(html,"og:title")||academyMeta(html,"twitter:title")).trim();
  const description=(academyMeta(html,"og:description")||academyMeta(html,"description")||academyMeta(html,"twitter:description")).trim();
  const publishedRaw=academyMeta(html,"article:published_time")||academyMeta(html,"datePublished")||entry.lastmod||"";
  const publishedDate=publishedRaw?new Date(publishedRaw):null;
  if(!title||!publishedDate||Number.isNaN(publishedDate.getTime()))return null;
  const summary=strip(description).slice(0,320);
  return {
    id:stableNewsId(url,title),
    title:strip(title).slice(0,240),
    summary,
    url,
    publishedAt:publishedDate.toISOString(),
    source:"GenAI Academy",
    sourceType:"publisher",
    feedId:"genai-academy",
    topic:classify(title,summary),
    feedTopic:"AI",
    image:"",
    domain:domain(url)
  };
}
async function fetchAcademyNews(){
  const now=Date.now();
  if(academyCache.at&&now-academyCache.at<ACADEMY_CACHE_MS)return academyCache.items;
  try{
    const response=await fetch(ACADEMY_SITEMAP_URL,{
      headers:{accept:"application/xml,text/xml;q=0.9,*/*;q=0.5","user-agent":"NextBitUpdates/1.0 (+https://nextbit-updates-r6k2.onrender.com/)"},
      signal:AbortSignal.timeout(12000)
    });
    if(!response.ok)throw new Error("GenAI Academy sitemap returned HTTP "+response.status);
    const xml=(await response.text()).slice(0,1500000);
    const entries=[...xml.matchAll(/<url\b[^>]*>([\s\S]*?)<\/url>/gi)].map(match=>{
      const block=match[1];
      const loc=block.match(/<loc[^>]*>([\s\S]*?)<\/loc>/i)?.[1]||"";
      const lastmod=block.match(/<lastmod[^>]*>([\s\S]*?)<\/lastmod>/i)?.[1]||"";
      return{url:decodeXml(loc.trim()),lastmod:decodeXml(lastmod.trim())};
    }).filter(entry=>{
      try{
        const url=new URL(entry.url);
        return url.hostname==="academynews.genai.works"&&url.pathname.startsWith("/p/");
      }catch{return false}
    });
    if(!entries.length)throw new Error("No public GenAI Academy post URLs were found in the sitemap");
    entries.sort((a,b)=>{
      const ad=Date.parse(a.lastmod||"");
      const bd=Date.parse(b.lastmod||"");
      return Number.isFinite(ad)&&Number.isFinite(bd)?bd-ad:0;
    });
    const selected=entries.slice(0,8);
    const imported=[];
    for(let i=0;i<selected.length;i+=4){
      const batch=await Promise.allSettled(selected.slice(i,i+4).map(fetchAcademyPost));
      for(const result of batch)if(result.status==="fulfilled"&&result.value)imported.push(result.value);
    }
    if(!imported.length)throw new Error("GenAI Academy pages did not return usable headline metadata");
    imported.sort((a,b)=>new Date(b.publishedAt)-new Date(a.publishedAt));
    academyCache={at:Date.now(),items:imported};
    return imported;
  }catch(error){
    if(academyCache.items.length){
      console.warn("[NextBit] GenAI Academy refresh failed; using last cached headlines:",error?.message||error);
      return academyCache.items;
    }
    throw error;
  }
}
export const NEWS_FEEDS=[
  {id:"google-ai",name:"Google News",type:"google",topic:"AI",url:GOOGLE("AI technology OR artificial intelligence")},
  {id:"google-cyber",name:"Google News",type:"google",topic:"Cybersecurity",url:GOOGLE("cybersecurity OR cyber attack OR data breach")},
  {id:"google-software",name:"Google News",type:"google",topic:"Software",url:GOOGLE("software engineering OR developer OR cloud computing")},
  {id:"google-hardware",name:"Google News",type:"google",topic:"Hardware",url:GOOGLE("semiconductors OR chips OR GPU OR processor")},
  {id:"google-robotics",name:"Google News",type:"google",topic:"Robotics",url:GOOGLE("robotics OR humanoid robot")},
  {id:"google-africa",name:"Google News",type:"google",topic:"Africa Tech",url:GOOGLE("Africa technology OR African startups OR Rwanda technology")},
  {id:"google-space",name:"Google News",type:"google",topic:"Space Tech",url:GOOGLE("space technology OR satellite OR NASA")},
  {id:"techcrunch",name:"TechCrunch",type:"publisher",topic:"Startups",url:"https://techcrunch.com/feed/"},
  {id:"the-verge",name:"The Verge",type:"publisher",topic:"Technology",url:"https://www.theverge.com/rss/index.xml"},
  {id:"ars",name:"Ars Technica",type:"publisher",topic:"Technology",url:"https://feeds.arstechnica.com/arstechnica/index"},
  {id:"wired",name:"WIRED",type:"publisher",topic:"Technology",url:"https://www.wired.com/feed/rss"},
  {id:"nvidia",name:"NVIDIA",type:"official",topic:"AI & Hardware",url:"https://blogs.nvidia.com/feed/"},
  {id:"genai-academy",name:"GenAI Academy",type:"sitemap",topic:"AI",url:ACADEMY_SITEMAP_URL}
];

const strip=(value="")=>String(value).replace(/<[^>]+>/g," ").replace(/&nbsp;/g," ").replace(/&amp;/g,"&").replace(/&#39;/g,"'").replace(/&quot;/g,'"').replace(/\s+/g," ").trim();
const imageFrom=(item)=>item.enclosure?.url||item["media:content"]?.url||item["media:thumbnail"]?.url||(item.content?.match(/<img[^>]+src=["']([^"']+)/i)?.[1]||"");
const domain=(url="")=>{try{return new URL(url).hostname.replace(/^www\./,"")}catch{return ""}};
const classify=(title="",summary="")=>{const text=(title+" "+summary).toLowerCase();if(/cyber|hack|breach|malware|ransom|vulnerability|security/.test(text))return"Cybersecurity";if(/(potato chips|lays|lay's|crisps|doritos|pringles|tortilla chips|corn chips|cheese chips|holiday chips)/.test(text)&&!/(silicon|semiconductor|chipset|gpu|cpu|processor|nvidia|amd|intel|tsmc)/.test(text))return"Technology";if(/semiconductor|chip|gpu|cpu|processor|silicon|hardware/.test(text))return"Hardware";if(/robot|drone|autonom/.test(text))return"Robotics";if(/africa|rwanda|kenya|nigeria|ghana|uganda|ethiopia|tanzania/.test(text))return"Africa Tech";if(/space|satellite|rocket|nasa|moon|mars/.test(text))return"Space Tech";if(/startup|funding|venture|unicorn|seed round|series [ab]|accelerator|incubator/.test(text))return"Startups";if(/cloud|developer|software|programming|browser|app|database|open source/.test(text))return"Software";if(/artificial intelligence|machine learning|\bai\b|\bllm\b|\bml\b|\bgenai\b|\bxai\b|neural|openai|anthropic|gemini|chatgpt|copilot|deepseek|mistral/.test(text))return"AI";return"Technology"};
const parseDate=(value)=>{const d=value?new Date(value):new Date();return Number.isNaN(d.getTime())?new Date():d};
export const stableNewsId=(url="",title="")=>`news:${createHash("sha256").update(String(url||title)).digest("hex")}`;
const normalize=({item,feed})=>{const title=strip(item.title||"Untitled technology story");const summary=strip(item.contentSnippet||item.content||item.summary||"").slice(0,500);const url=item.link||item.guid||"";const publishedAt=parseDate(item.isoDate||item.pubDate);return{id:stableNewsId(url,title),title,summary,url,publishedAt:publishedAt.toISOString(),source:feed.name,sourceType:feed.type,feedId:feed.id,topic:classify(title,summary),feedTopic:feed.topic,image:imageFrom(item),domain:domain(url)}};
const countTopics=(items)=>items.reduce((acc,x)=>{const k=x.topic||x.feedTopic||"Technology";acc[k]=(acc[k]||0)+1;return acc},{});
let cache={at:0,items:[],errors:[]};
export async function getTrending({topic="all",limit=60,refresh=false}={}){const now=Date.now();if(!refresh&&cache.items.length&&now-cache.at<5*60*1000){const live=filter(cache.items,topic).slice(0,limit);if(live.length){return{items:live,updatedAt:new Date(cache.at).toISOString(),errors:cache.errors,topics:countTopics(cache.items)}}const cached=await getCachedNews({topic,limit});return{items:cached,updatedAt:cached.length?(cached[0]?.publishedAt||new Date().toISOString()):new Date(cache.at||Date.now()).toISOString(),errors:cache.errors,topics:countTopics(cached)}}const results=await Promise.allSettled(NEWS_FEEDS.map(async feed=>{if(feed.type==="sitemap")return await fetchAcademyNews();const parsed=await parser.parseURL(feed.url);return parsed.items.map(item=>normalize({item,feed}))}));const items=[];const errors=[];for(let i=0;i<results.length;i++){const r=results[i];if(r.status==="fulfilled")items.push(...r.value);else errors.push({feed:NEWS_FEEDS[i].name,topic:NEWS_FEEDS[i].topic,error:String(r.reason?.message||r.reason)})}const unique=new Map();const seenTitles=new Set();for(const item of items){const key=(item.url||item.title).toLowerCase();const tk=(String(item.title||"").toLowerCase().split(/\s+[-|]\s+/)[0].replace(/[^a-z0-9]+/g,"").slice(0,80));if(!unique.has(key)&&!seenTitles.has(tk)){unique.set(key,item);seenTitles.add(tk)}}const sorted=[...unique.values()].sort((a,b)=>new Date(b.publishedAt)-new Date(a.publishedAt));cache={at:now,items:sorted,errors};return{items:filter(sorted,topic).slice(0,limit),updatedAt:new Date(now).toISOString(),errors,topics:countTopics(sorted)}};
function filter(items,topic){if(!topic||topic==="all")return items;const words=String(topic).toLowerCase().split(/[^a-z]+/).filter(Boolean);return items.filter(x=>{const t=String(x.topic||"").toLowerCase();const f=String(x.feedTopic||"").toLowerCase();if(t===words.join(" ")||f===words.join(" "))return true;if(!words.length)return false;const fw=f.split(/[^a-z]+/).filter(Boolean);return words.length>1?words.every(w=>fw.includes(w)):(fw.includes(words[0])&&t!=="technology")})};


export async function syncTrendingToDb(items=[]){
  if(!hasDatabase()||!items.length)return 0;
  let saved=0;
  for(const item of items){
    if(!item.url)continue;
    try{
      await q("INSERT INTO news_items(id,canonical_url,title,summary,category,source_name,source_type,published_at,image_url) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(canonical_url) DO UPDATE SET title=EXCLUDED.title,summary=EXCLUDED.summary,category=EXCLUDED.category,source_name=EXCLUDED.source_name,source_type=EXCLUDED.source_type,published_at=EXCLUDED.published_at,image_url=EXCLUDED.image_url,fetched_at=NOW()",
        [item.id,item.url,item.title,item.summary,item.topic,item.source,item.sourceType,item.publishedAt,item.image||null]);
      saved++;
    }catch(error){console.warn("[NextBit] news cache write failed",error?.message||error)}
  }
  return saved;
}
export async function getCachedNews({topic="all",limit=60}={}){
  if(!hasDatabase())return[];
  try{
    const params=[limit];
    let where="";
    if(topic&&topic!=="all"){where=" WHERE category=$2";params.push(topic)}
    const r=await q("SELECT id,canonical_url AS url,title,summary,category AS topic,source_name AS source,source_type AS sourceType,published_at AS publishedAt,image_url AS image FROM news_items"+where+" ORDER BY published_at DESC LIMIT $1",params);
    return r.rows;
  }catch(error){console.warn("[NextBit] cached news read failed",error?.message||error);return[]}
}
