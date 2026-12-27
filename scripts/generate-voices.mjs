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
const defaults = { story: "OZ0L6eISlOejga3XjDFt", blessing: "gOupLcAkjEnguROwi4oS" };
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
