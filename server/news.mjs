import Parser from "rss-parser";import{createHash}from"node:crypto";import{hasDatabase,q}from"./db.mjs";

const parser=new Parser({timeout:8000,customFields:{item:[["media:content","media:content",{keepArray:false}],["media:thumbnail","media:thumbnail",{keepArray:false}]]}});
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
export const NEWS_FEEDS = [
  // Broad technology discovery feeds already used by NextBit.
  { id: "google-ai", name: "Google News · AI", sourceUrl: "https://news.google.com/", type: "google", topic: "AI", url: GOOGLE("AI technology OR artificial intelligence") },
  { id: "google-cyber", name: "Google News · Cybersecurity", sourceUrl: "https://news.google.com/", type: "google", topic: "Cybersecurity", url: GOOGLE("cybersecurity OR cyber attack OR data breach") },
  { id: "google-software", name: "Google News · Software", sourceUrl: "https://news.google.com/", type: "google", topic: "Software", url: GOOGLE("software engineering OR developer OR cloud computing") },
  { id: "google-hardware", name: "Google News · Hardware", sourceUrl: "https://news.google.com/", type: "google", topic: "Hardware", url: GOOGLE("semiconductors OR chips OR GPU OR processor") },
  { id: "google-robotics", name: "Google News · Robotics", sourceUrl: "https://news.google.com/", type: "google", topic: "Robotics", url: GOOGLE("robotics OR humanoid robot") },
  { id: "google-africa", name: "Google News · Africa Tech", sourceUrl: "https://news.google.com/", type: "google", topic: "Africa Tech", url: GOOGLE("Africa technology OR African startups OR Rwanda technology") },
  { id: "google-space", name: "Google News · Space Tech", sourceUrl: "https://news.google.com/", type: "google", topic: "Space Tech", url: GOOGLE("space technology OR satellite OR NASA") },

  // General technology publishers.
  { id: "techcrunch", name: "TechCrunch", sourceUrl: "https://techcrunch.com/", type: "publisher", topic: "Startups", url: "https://techcrunch.com/feed/" },
  { id: "the-verge", name: "The Verge", sourceUrl: "https://www.theverge.com/", type: "publisher", topic: "Technology", url: "https://www.theverge.com/rss/index.xml" },
  { id: "ars", name: "Ars Technica", sourceUrl: "https://arstechnica.com/", type: "publisher", topic: "Technology", url: "https://feeds.arstechnica.com/arstechnica/index" },
  { id: "wired", name: "WIRED", sourceUrl: "https://www.wired.com/", type: "publisher", topic: "Technology", url: "https://www.wired.com/feed/rss" },

  // Official AI, machine-learning and research publisher feeds.
  { id: "openai", name: "OpenAI News", sourceUrl: "https://openai.com/news/", type: "official", topic: "AI", url: "https://openai.com/news/rss.xml" },
  { id: "google-ai-blog", name: "Google AI Blog", sourceUrl: "https://blog.google/innovation-and-ai/technology/ai/", type: "official", topic: "AI", url: "https://blog.google/innovation-and-ai/technology/ai/rss/" },
  { id: "deepmind", name: "Google DeepMind", sourceUrl: "https://deepmind.google/", type: "official", topic: "AI", url: "https://deepmind.google/blog/rss.xml" },
  { id: "huggingface", name: "Hugging Face Blog", sourceUrl: "https://huggingface.co/blog", type: "official", topic: "AI", url: "https://huggingface.co/blog/feed.xml" },
  { id: "aws-ml", name: "AWS Machine Learning", sourceUrl: "https://aws.amazon.com/blogs/machine-learning/", type: "official", topic: "AI", url: "https://aws.amazon.com/blogs/machine-learning/feed/" },
  { id: "mistral", name: "Mistral News", sourceUrl: "https://mistral.ai/news", type: "official", topic: "AI", url: "https://mistral.ai/news/rss" },
  { id: "apple-ml", name: "Apple Machine Learning Research", sourceUrl: "https://machinelearning.apple.com/", type: "official", topic: "AI", url: "https://machinelearning.apple.com/rss.xml" },
  { id: "google-research", name: "Google Research", sourceUrl: "https://research.google/blog/", type: "official", topic: "AI", url: "https://research.google/blog/rss/" },
  { id: "nvidia", name: "NVIDIA", sourceUrl: "https://www.nvidia.com/", type: "official", topic: "AI & Hardware", url: "https://blogs.nvidia.com/feed/" },
  { id: "nvidia-developer", name: "NVIDIA Developer Blog", sourceUrl: "https://developer.nvidia.com/", type: "official", topic: "AI & Hardware", url: "https://developer.nvidia.com/blog/feed/" },
  { id: "genai-academy", name: "GenAI Academy", sourceUrl: "https://academynews.genai.works/", type: "sitemap", topic: "AI", url: ACADEMY_SITEMAP_URL },

  // Cybersecurity reporting, incident intelligence and official advisories.
  { id: "bleepingcomputer", name: "BleepingComputer", sourceUrl: "https://www.bleepingcomputer.com/", type: "publisher", topic: "Cybersecurity", url: "https://www.bleepingcomputer.com/feed/" },
  { id: "krebs", name: "Krebs on Security", sourceUrl: "https://krebsonsecurity.com/", type: "publisher", topic: "Cybersecurity", url: "https://krebsonsecurity.com/feed/" },
  { id: "the-hacker-news", name: "The Hacker News", sourceUrl: "https://thehackernews.com/", type: "publisher", topic: "Cybersecurity", url: "https://feeds.feedburner.com/TheHackersNews" },
  { id: "dark-reading", name: "Dark Reading", sourceUrl: "https://www.darkreading.com/", type: "publisher", topic: "Cybersecurity", url: "https://www.darkreading.com/rss.xml" },
  { id: "cisa", name: "CISA Cybersecurity Advisories", sourceUrl: "https://www.cisa.gov/", type: "official", topic: "Cybersecurity", url: "https://www.cisa.gov/cybersecurity-advisories/all.xml" },
  { id: "uk-ncsc", name: "UK National Cyber Security Centre", sourceUrl: "https://www.ncsc.gov.uk/", type: "official", topic: "Cybersecurity", url: "https://www.ncsc.gov.uk/api/1/services/v1/all-rss-feed.xml" },
  { id: "ubuntu-security", name: "Ubuntu Security Notices", sourceUrl: "https://ubuntu.com/security/notices", type: "official", topic: "Cybersecurity", url: "https://ubuntu.com/security/notices/rss.xml" },

  // Electronics, embedded systems, maker projects, hardware and repair.
  { id: "hackaday", name: "Hackaday", sourceUrl: "https://hackaday.com/", type: "publisher", topic: "Hardware", url: "https://hackaday.com/feed/" },
  { id: "arduino", name: "Arduino Blog", sourceUrl: "https://blog.arduino.cc/", type: "official", topic: "Hardware", url: "https://blog.arduino.cc/feed/" },
  { id: "adafruit", name: "Adafruit Blog", sourceUrl: "https://blog.adafruit.com/", type: "official", topic: "Hardware", url: "https://blog.adafruit.com/feed/" },
  { id: "raspberrypi-magazine", name: "Raspberry Pi Magazine", sourceUrl: "https://magazine.raspberrypi.com/", type: "publisher", topic: "Hardware", url: "https://magazine.raspberrypi.com/feed" },
  { id: "raspberrypi-news", name: "Raspberry Pi News", sourceUrl: "https://www.raspberrypi.com/news/", type: "official", topic: "Hardware", url: "https://www.raspberrypi.com/news/feed/" },
  { id: "espressif", name: "Espressif Developer Portal", sourceUrl: "https://developer.espressif.com/", type: "official", topic: "Hardware", url: "https://developer.espressif.com/index.xml" },
  { id: "ifixit", name: "iFixit News", sourceUrl: "https://www.ifixit.com/News", type: "publisher", topic: "Hardware", url: "https://www.ifixit.com/News/rss" },

  // African technology reporting and startup ecosystem.
  { id: "techcabal", name: "TechCabal", sourceUrl: "https://techcabal.com/", type: "publisher", topic: "Africa Tech", url: "https://techcabal.com/feed/" },
  { id: "techpoint-africa", name: "Techpoint Africa", sourceUrl: "https://techpoint.africa/", type: "publisher", topic: "Africa Tech", url: "https://techpoint.africa/feed/" },

  // Software engineering, cloud infrastructure and developer communities.
  { id: "github-blog", name: "GitHub Blog", sourceUrl: "https://github.blog/", type: "official", topic: "Software", url: "https://github.blog/feed/" },
  { id: "stackoverflow-blog", name: "Stack Overflow Blog", sourceUrl: "https://stackoverflow.blog/", type: "publisher", topic: "Software", url: "https://stackoverflow.blog/feed/" },
  { id: "infoq", name: "InfoQ", sourceUrl: "https://www.infoq.com/", type: "publisher", topic: "Software", url: "https://feeds.feedburner.com/InfoQ" },
  { id: "cloudflare-blog", name: "Cloudflare Blog", sourceUrl: "https://blog.cloudflare.com/", type: "official", topic: "Software", url: "https://blog.cloudflare.com/rss/" },

  // Open research feeds; only paper metadata and short excerpts are indexed.
  { id: "arxiv-ai", name: "arXiv · Artificial Intelligence", sourceUrl: "https://arxiv.org/list/cs.AI/recent", type: "research", topic: "AI", url: "https://export.arxiv.org/rss/cs.AI" },
  { id: "arxiv-security", name: "arXiv · Computer Security", sourceUrl: "https://arxiv.org/list/cs.CR/recent", type: "research", topic: "Cybersecurity", url: "https://export.arxiv.org/rss/cs.CR" },
  { id: "arxiv-robotics", name: "arXiv · Robotics", sourceUrl: "https://arxiv.org/list/cs.RO/recent", type: "research", topic: "Robotics", url: "https://export.arxiv.org/rss/cs.RO" },
  { id: "arxiv-vision", name: "arXiv · Computer Vision", sourceUrl: "https://arxiv.org/list/cs.CV/recent", type: "research", topic: "AI", url: "https://export.arxiv.org/rss/cs.CV" }
];

export async function syncNewsSourcesToDb() {
  if (!hasDatabase()) return 0;
  let saved = 0;
  const seen = new Set();
  for (const feed of NEWS_FEEDS) {
    const url = feed.sourceUrl || feed.url;
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const reliability = feed.type === "official" || feed.type === "research" ? "trusted" : "review";
    const notes = feed.type === "sitemap"
      ? "Metadata-only import from the public sitemap: headline, short description, publication date and canonical source link. Do not republish full newsletter text or media without permission."
      : `Public ${feed.type} feed. NextBit indexes the headline, a short feed excerpt, publication date, publisher attribution and original source link; it does not republish full articles.`;
    try {
      await q(
        "INSERT INTO sources(name,url,reliability,verification_notes) VALUES($1,$2,$3,$4) ON CONFLICT(url) DO UPDATE SET name=EXCLUDED.name,reliability=CASE WHEN sources.reliability='trusted' THEN sources.reliability ELSE EXCLUDED.reliability END,verification_notes=EXCLUDED.verification_notes",
        [feed.name, url, reliability, notes]
      );
      saved++;
    } catch (error) {
      console.warn("[NextBit] source registry sync failed for", feed.name, error?.message || error);
    }
  }
  return saved;
}


const strip=(value="")=>String(value).replace(/<[^>]+>/g," ").replace(/&nbsp;/g," ").replace(/&amp;/g,"&").replace(/&#39;/g,"'").replace(/&quot;/g,'"').replace(/\s+/g," ").trim();
const imageFrom=(item)=>item.enclosure?.url||item["media:content"]?.url||item["media:thumbnail"]?.url||(item.content?.match(/<img[^>]+src=["']([^"']+)/i)?.[1]||"");
const domain=(url="")=>{try{return new URL(url).hostname.replace(/^www\./,"")}catch{return ""}};
const classify=(title="",summary="")=>{const text=(title+" "+summary).toLowerCase();if(/cyber|hack|breach|malware|ransom|vulnerability|security/.test(text))return"Cybersecurity";if(/(potato chips|lays|lay's|crisps|doritos|pringles|tortilla chips|corn chips|cheese chips|holiday chips)/.test(text)&&!/(silicon|semiconductor|chipset|gpu|cpu|processor|nvidia|amd|intel|tsmc)/.test(text))return"Technology";if(/semiconductor|chip|gpu|cpu|processor|silicon|hardware/.test(text))return"Hardware";if(/robot|drone|autonom/.test(text))return"Robotics";if(/africa|rwanda|kenya|nigeria|ghana|uganda|ethiopia|tanzania/.test(text))return"Africa Tech";if(/space|satellite|rocket|nasa|moon|mars/.test(text))return"Space Tech";if(/startup|funding|venture|unicorn|seed round|series [ab]|accelerator|incubator/.test(text))return"Startups";if(/cloud|developer|software|programming|browser|app|database|open source/.test(text))return"Software";if(/artificial intelligence|machine learning|\bai\b|\bllm\b|\bml\b|\bgenai\b|\bxai\b|neural|openai|anthropic|gemini|chatgpt|copilot|deepseek|mistral/.test(text))return"AI";return"Technology"};
const parseDate=(value)=>{const d=value?new Date(value):new Date();return Number.isNaN(d.getTime())?new Date():d};
export const stableNewsId=(url="",title="")=>`news:${createHash("sha256").update(String(url||title)).digest("hex")}`;
const normalize=({item,feed})=>{const title=strip(item.title||"Untitled technology story");const summary=strip(item.contentSnippet||item.summary||item.description||"").slice(0,320);const url=item.link||item.guid||"";const publishedAt=parseDate(item.isoDate||item.pubDate);return{id:stableNewsId(url,title),title,summary,url,publishedAt:publishedAt.toISOString(),source:feed.name,sourceType:feed.type,feedId:feed.id,topic:classify(title,summary),feedTopic:feed.topic,image:imageFrom(item),domain:domain(url)}};
const countTopics=(items)=>items.reduce((acc,x)=>{const k=x.topic||x.feedTopic||"Technology";acc[k]=(acc[k]||0)+1;return acc},{});
const FEED_CACHE_MS = 15 * 60 * 1000;
const feedCache = new Map();
let cache={at:0,items:[],errors:[]};

async function mapSettledWithConcurrency(items, concurrency, mapper) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      try {
        results[index] = { status: "fulfilled", value: await mapper(items[index]) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  });
  await Promise.all(workers);
  return results;
}

async function loadFeed(feed, refresh) {
  const previous = feedCache.get(feed.id);
  if (!refresh && previous && Date.now() - previous.at < FEED_CACHE_MS) {
    return { items: previous.items, error: null };
  }
  try {
    let items;
    if (feed.type === "sitemap") {
      items = await fetchAcademyNews();
    } else {
      const parsed = await parser.parseURL(feed.url);
      items = parsed.items.slice(0, 30).map(item => normalize({ item, feed }));
    }
    feedCache.set(feed.id, { at: Date.now(), items });
    return { items, error: null };
  } catch (error) {
    if (previous?.items?.length) {
      return { items: previous.items, error: String(error?.message || error) };
    }
    throw error;
  }
}
export async function getTrending({ topic = "all", limit = 60, refresh = false } = {}) {
  const now = Date.now();
  if (!refresh && cache.items.length && now - cache.at < 5 * 60 * 1000) {
    const live = filter(cache.items, topic).slice(0, limit);
    if (live.length) {
      return {
        items: live,
        updatedAt: new Date(cache.at).toISOString(),
        errors: cache.errors,
        topics: countTopics(cache.items)
      };
    }
    const cached = await getCachedNews({ topic, limit });
    return {
      items: cached,
      updatedAt: cached.length ? (cached[0]?.publishedAt || new Date().toISOString()) : new Date(cache.at || Date.now()).toISOString(),
      errors: cache.errors,
      topics: countTopics(cached)
    };
  }

  // Keep network pressure bounded on the free Render instance. Each publisher
  // has its own 15-minute cache and a previous successful result survives outages.
  const results = await mapSettledWithConcurrency(NEWS_FEEDS, 10, feed => loadFeed(feed, refresh));
  const items = [];
  const errors = [];
  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    if (result.status === "fulfilled") {
      items.push(...result.value.items);
      if (result.value.error) {
        errors.push({ feed: NEWS_FEEDS[i].name, topic: NEWS_FEEDS[i].topic, error: result.value.error });
      }
    } else {
      errors.push({
        feed: NEWS_FEEDS[i].name,
        topic: NEWS_FEEDS[i].topic,
        error: String(result.reason?.message || result.reason)
      });
    }
  }

  const unique = new Map();
  const seenTitles = new Set();
  for (const item of items) {
    const key = (item.url || item.title).toLowerCase();
    const titleKey = String(item.title || "")
      .toLowerCase()
      .split(/\s+[-|]\s+/)[0]
      .replace(/[^a-z0-9]+/g, "")
      .slice(0, 80);
    if (!unique.has(key) && !seenTitles.has(titleKey)) {
      unique.set(key, item);
      seenTitles.add(titleKey);
    }
  }
  const sorted = [...unique.values()].sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt));
  cache = { at: now, items: sorted, errors };
  return {
    items: filter(sorted, topic).slice(0, limit),
    updatedAt: new Date(now).toISOString(),
    errors,
    topics: countTopics(sorted)
  };
}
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
