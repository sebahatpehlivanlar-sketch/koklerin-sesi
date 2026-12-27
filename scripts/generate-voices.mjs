#!/usr/bin/env node
// Generate static narration assets. The key stays in GitHub Actions secrets.
import fs from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import crypto from "node:crypto";
const dry = process.argv.includes("--dry-run");
const html = await fs.readFile("index.html", "utf8");
const begin = html.indexOf("const MINI_SERENDER_SVG");
const end = html.indexOf("let currentIdx", begin);
if (begin < 0 || end < 0) throw new Error("Could not locate the stop data in index.html.");
const stops = vm.runInNewContext(html.slice(begin, end) + "\nSTOPS;", Object.create(null), {timeout: 1000});
const key = process.env.ELEVENLABS_API_KEY;
const model = process.env.ELEVENLABS_MODEL_ID || "eleven_multilingual_v2";
// Choose project-specific designed voices (available with the Free plan's custom voice slots).
// Existing voice names are looked up before creating anything to avoid duplicate charges and slots.
const defaults = { story: "dry-run-story", blessing: "dry-run-blessing" };
async function elevenJson(method, endpoint, data) {
  const res = await fetch("https://api.elevenlabs.io"+endpoint,{
    method, headers:{"xi-api-key":key,"Content-Type":"application/json","Accept":"application/json"},
    ...(data ? {body:JSON.stringify(data)} : {}),
    signal:AbortSignal.timeout(120000)
  });
  const body = await res.json().catch(()=>({}));
  if(!res.ok) {
    const detail=body?.detail||{};
    const labels=[detail.type,detail.code,detail.status].filter(v=>typeof v==="string" && /^[a-zA-Z0-9_-]{1,80}$/.test(v));
    throw new Error("ElevenLabs "+endpoint.split("?")[0]+" returned HTTP "+res.status+" ["+labels.join(", ")+"]");
  }
  return body;
}
const specs={
  story:{
    name:"Koklerin Sesi - Kadin Anlatici",
    description:"A warm, natural adult female storyteller with a native standard Turkish accent, clear diction and gentle educational delivery. She speaks Turkish as a native speaker and fluent international English. Calm medium pace, sincere, expressive but not theatrical. No music, no effects."
  },
  blessing:{
    name:"Koklerin Sesi - Erkek Anlatici",
    description:"A warm, grounded adult male narrator with a native standard Turkish accent, clear diction and kindly storytelling delivery. He speaks Turkish as a native speaker and fluent international English. Natural medium pace, friendly and reassuring, like a cultural guide. No music, no effects."
  }
};
const previewText="Karadeniz'in yemyeşil vadilerinden selamlar. Yeni yıl, ailelerimizin ve komşularımızın bir araya geldiği, geleneklerimizi yaşattığımız güzel bir zamandır.";
if (!dry) {
  if(!key) throw new Error("Add ELEVENLABS_API_KEY under Settings > Secrets and variables > Actions.");
  for(const kind of ["story","blessing"]) {
    // Explicit voice configuration from repository variables always takes priority.
    if(["TR","EN"].every(l=>process.env["ELEVENLABS_VOICE_"+l+"_"+kind.toUpperCase()])) continue;
    const spec=specs[kind];
    const list=await elevenJson("GET","/v2/voices?voice_type=personal&page_size=100&search="+encodeURIComponent(spec.name));
    const found=list.voices?.find(v=>v.name===spec.name && v.category==="generated");
    if(found?.voice_id) {
      defaults[kind]=found.voice_id;
      console.log("Reusing project voice: "+kind);
      continue;
    }
    // One preview request per role. No paid-plan upgrade or external billing action.
    const designed=await elevenJson("POST","/v1/text-to-voice/design",{
      voice_description:spec.description,model_id:"eleven_ttv_v4",text:previewText,
      guidance_scale:5,stream_previews:true
    });
    const preview=designed.previews?.find(v=>v.language==="tr"&&v.generated_voice_id) || designed.previews?.find(v=>v.generated_voice_id);
    if(!preview?.generated_voice_id)throw new Error("No preview received for "+kind);
    const saved=await elevenJson("POST","/v1/text-to-voice",{
      voice_name:spec.name,voice_description:spec.description,generated_voice_id:preview.generated_voice_id,
      labels:{language:"tr",gender:kind==="story"?"female":"male",use_case:"narrative_story"}
    });
    if(!saved.voice_id)throw new Error("No saved voice ID returned for "+kind);
    defaults[kind]=saved.voice_id;
    console.log("Created project voice: "+kind);
  }
}
const entities = {"amp":"&","lt":"<","gt":">","quot":'"',"apos":"'","nbsp":"\u00a0"};
const plain = (value) => value.replace(/<[^>]*>/g,"").replace(/&(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos|nbsp);/gi, (match,code) => {
  const c = code.toLowerCase();
  if (c.startsWith("#x")) return String.fromCodePoint(parseInt(c.slice(2),16));
  if (c.startsWith("#")) return String.fromCodePoint(parseInt(c.slice(1),10));
  return entities[c] ?? match;
});
const tasks = [];
for (const stop of stops) {
  if (!/^[a-z0-9-]+$/.test(stop.id)) throw new Error("Invalid stop id");
  for (const lang of ["tr","en"]) {
    for (const kind of ["story","blessing"]) {
      const text = plain(stop[lang][kind]).replace(/3Anağani|N3anağani|Tzanaağne|Tsana Aghani/g,lang === "tr" ? "Sanağani" : "Tsana Aghani");
      const voice = process.env["ELEVENLABS_VOICE_" + lang.toUpperCase() + "_" + kind.toUpperCase()] || defaults[kind];
      if (!text.trim() || !/^[A-Za-z0-9_-]+$/.test(voice)) throw new Error("Invalid narration settings");
      const name = [stop.id,lang,kind].join("-");
      const hash = crypto.createHash("sha256").update(JSON.stringify([text,voice,model,"mp3_44100_128"])).digest("hex");
      tasks.push({name,text,voice,lang,hash});
    }
  }
}
if (new Set(tasks.map(t=>t.name)).size !== tasks.length) throw new Error("Duplicate asset names");
console.log("Narration: " + tasks.length + " clips, " + tasks.reduce((sum,t)=>sum+Array.from(t.text).length,0) + " characters; model: " + model);
if (dry) process.exit(0);
if (!key) throw new Error("Add ELEVENLABS_API_KEY under Settings > Secrets and variables > Actions.");
await fs.mkdir("audio",{recursive:true});
let manifest = {};
try { manifest = JSON.parse(await fs.readFile("audio/manifest.json","utf8")); } catch (e) {if (e.code !== "ENOENT") throw e;}
const next = {};
for (const task of tasks) {
  const file = path.join("audio",task.name+".mp3");
  const exists = await fs.stat(file).then(s=>s.size>100).catch(()=>false);
  if (exists && manifest[task.name]?.hash===task.hash) {
    console.log("Unchanged: "+task.name);
  } else {
    const url = "https://api.elevenlabs.io/v1/text-to-speech/" + encodeURIComponent(task.voice) + "?output_format=mp3_44100_128";
    const response = await fetch(url,{
      method:"POST",
      headers:{"xi-api-key":key,"Content-Type":"application/json","Accept":"audio/mpeg"},
      body: JSON.stringify({text:task.text,model_id:model}),
      signal: AbortSignal.timeout(120000)
    });
    if (!response.ok) {
      // Log only structured error identifiers; never log response text or credentials.
      const body = await response.json().catch(()=>({}));
      const detail = body?.detail || {};
      const labels = [detail.type,detail.code,detail.status].filter(v=>typeof v==="string" && /^[a-zA-Z0-9_-]{1,80}$/.test(v));
      throw new Error("ElevenLabs returned HTTP "+response.status+" for "+task.name+(labels.length?" ["+labels.join(", ")+"]":"")+". Check API key, voice availability and credits.");
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length<100 || !response.headers.get("content-type")?.includes("audio/")) throw new Error("Invalid audio for "+task.name);
    await fs.writeFile(file+".tmp",bytes);
    await fs.rename(file+".tmp",file);
    console.log("Generated: "+task.name);
  }
  next[task.name]={hash:task.hash,text:task.text};
}
await fs.writeFile("audio/manifest.json",JSON.stringify(next,null,2)+"\n");
await fs.writeFile("audio/manifest.js","window.ROOTS_VOICE_FILES = "+JSON.stringify(next)+";\n");
console.log("All narration assets ready.");
