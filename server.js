const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const { spawn } = require("child_process");
const ffmpegPath = require("ffmpeg-static");
const { MsEdgeTTS, OUTPUT_FORMAT } = require("msedge-tts");

const app = express();
const PORT = process.env.PORT || 10000;

app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ extended: true, limit: "50mb" }));

const UPLOAD_DIR = path.join(__dirname, "uploads");
const OUTPUT_DIR = path.join(__dirname, "outputs");
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
if (!fs.existsSync(OUTPUT_DIR)) fs.mkdirSync(OUTPUT_DIR, { recursive: true });

app.use("/outputs", express.static(OUTPUT_DIR));

const upload = multer({
  dest: UPLOAD_DIR,
  limits: { fileSize: 100 * 1024 * 1024 }
});

const jobs = new Map();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cleanupFiles(fileList) {
  for (const f of fileList) {
    try {
      if (f && fs.existsSync(f)) fs.unlinkSync(f);
    } catch (_) {}
  }
}

// ==================================
// PWA MANIFEST, ICON & SERVICE WORKER
// ==================================

app.get("/manifest.json", (req, res) => {
  res.json({
    name: "Khmer AI Song Cover Pro",
    short_name: "Khmer Song AI",
    start_url: "/",
    display: "standalone",
    background_color: "#080d18",
    theme_color: "#080d18",
    icons: [
      {
        src: "/icon.svg",
        sizes: "512x512",
        type: "image/svg+xml",
        purpose: "any maskable"
      }
    ]
  });
});

app.get("/icon.svg", (req, res) => {
  res.type("image/svg+xml").send(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
    <rect width="512" height="512" rx="110" fill="#080d18"/>
    <circle cx="256" cy="256" r="190" fill="#08b9d2" opacity="0.18"/>
    <text x="256" y="305" font-size="210" text-anchor="middle" fill="#27d8ee">🎵</text>
  </svg>`);
});

app.get("/sw.js", (req, res) => {
  res.type("application/javascript").send(`
    self.addEventListener("install", (e) => self.skipWaiting());
    self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
    self.addEventListener("fetch", (e) => e.respondWith(fetch(e.request)));
  `);
});

// ==================================
// GEMINI AI SONG WRITER
// ==================================

async function writeKhmerSong({ title, topic, style, voice, details }) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("មិនទាន់បានដាក់ GEMINI_API_KEY ក្នុង Render Environment ទេ");
  }

  const modelsToTry = [
    "gemini-3.5-flash-lite",
    "gemini-3.5-flash",
    "gemini-2.5-flash"
  ];

  const prompt = `អ្នកគឺជាអ្នកនិពន្ធបទចម្រៀងខ្មែរដែលមានជំនាញ។ សូមនិពន្ធបទចម្រៀងថ្មីជាភាសាខ្មែរទាំងស្រុង។
ចំណងជើង៖ ${title || "បង្កើតដោយស្វ័យប្រវត្តិ"}
ប្រធានបទ៖ ${topic || "ប្រធានបទទូទៅ"}
ប្រភេទភ្លេង៖ ${style || "Khmer Pop"}
សំឡេងច្រៀង៖ ${voice || "male"}
ព័ត៌មានបន្ថែម៖ ${details || "គ្មាន"}

សូមសរសេរឱ្យមាន [Intro], [Verse 1], [Chorus], [Verse 2], [Bridge], [Final Chorus], [Outro] ដោយមានចង្វាក់ និងពាក្យចួនពីរោះ។ កុំសរសេរការពន្យល់ក្រៅពីបទចម្រៀង។`;

  let lastError = "Gemini AI មិនអាចបង្កើតបទចម្រៀងបាន";

  for (let i = 0; i < modelsToTry.length; i++) {
    const model = modelsToTry[i];
    try {
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey
          },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.9, maxOutputTokens: 2048 }
          })
        }
      );

      const data = await response.json();
      if (response.ok) {
        const lyrics = data.candidates?.[0]?.content?.parts
          ?.map((p) => p.text || "")
          .join("\n")
          .trim();
        if (lyrics) return lyrics;
      } else {
        lastError = data.error?.message || lastError;
      }
    } catch (err) {
      lastError = err.message;
    }
    if (i < modelsToTry.length - 1) await sleep(1500);
  }

  throw new Error("AI មានបញ្ហា៖ " + lastError);
   }
           // ==================================
// FFMPEG HELPERS (LOW RAM)
// ==================================

function getAudioDurationSec(audioPath) {
  return new Promise((resolve) => {
    const proc = spawn(ffmpegPath, ["-i", audioPath]);
    let stderr = "";
    proc.stderr.on("data", (d) => (stderr += d.toString()));
    proc.on("close", () => {
      const m = stderr.match(/Duration:\s*(\d+):(\d+):(\d+\.\d+)/);
      if (m) {
        resolve(parseFloat(m[1]) * 3600 + parseFloat(m[2]) * 60 + parseFloat(m[3]));
      } else {
        resolve(60);
      }
    });
    proc.on("error", () => resolve(60));
  });
}

function runFfmpegWithProgress(args, jobId, estimatedDurationSec) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, args);
    let stderrLog = "";

    proc.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      stderrLog += text;
      const match = text.match(/time=(\d+):(\d+):(\d+\.\d+)/);
      if (match && jobs.has(jobId)) {
        const currentSec =
          parseFloat(match[1]) * 3600 +
          parseFloat(match[2]) * 60 +
          parseFloat(match[3]);
        const pct = Math.min(
          95,
          Math.max(15, Math.round((currentSec / Math.max(1, estimatedDurationSec)) * 80) + 15)
        );
        const job = jobs.get(jobId);
        job.progress = pct;
        job.message = "កំពុងបង្កើតវីដេអូ... (" + pct + "%)";
      }
    });

    proc.on("close", (code) => {
      if (code === 0) resolve();
      else {
        console.error("FFmpeg stderr:", stderrLog.slice(-1000));
        reject(new Error("FFmpeg បរាជ័យ (Code " + code + ")"));
      }
    });
    proc.on("error", reject);
  });
}

// ==================================
// MAIN WEB INTERFACE
// ==================================

app.get("/", (req, res) => {
  res.type("html").send(`<!DOCTYPE html>
<html lang="km">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#080d18">
<link rel="manifest" href="/manifest.json">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<title>Khmer AI Song Cover Pro</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#080d18;color:white;font-family:Arial,sans-serif}
header{padding:18px;background:#111b2c;border-bottom:1px solid #26364d}
h1{color:#27d8ee;font-size:21px;margin:0 0 5px}
main{padding:16px;max-width:750px;margin:auto}
.card{background:#111b2c;padding:18px;border:1px solid #26364d;border-radius:15px;margin-bottom:17px}
h2{font-size:18px;color:#35d9ef;margin-top:0}
label{display:block;margin:14px 0 7px;font-size:14px;color:#d6e4f0}
input,textarea,select{width:100%;padding:12px;border-radius:9px;background:#091321;color:white;border:1px solid #35465c;font-size:15px}
textarea{min-height:110px}
button,.download-btn{display:block;width:100%;padding:14px;border:0;border-radius:10px;background:#08b9d2;color:#001018;font-size:16px;text-align:center;font-weight:bold;margin-top:12px;text-decoration:none;cursor:pointer}
button:disabled{opacity:.5;cursor:not-allowed}
.secondary{background:#263a53;color:white}
.install-btn{background:linear-gradient(90deg,#16a34a,#22c55e);color:#fff;margin-top:12px;padding:12px;font-size:15px}
#status,#songStatus{color:#39e5b0;white-space:pre-wrap;font-size:14px;margin-top:10px}
#lyrics{min-height:220px;line-height:1.7}
video{width:100%;max-height:460px;border-radius:10px;margin-top:10px;background:#000}
small{color:#9eb2c9}
.progress-wrap{display:none;margin-top:14px;background:#091321;border-radius:10px;overflow:hidden;border:1px solid #35465c;height:26px;position:relative}
.progress-bar{height:100%;width:0%;background:linear-gradient(90deg,#08b9d2,#39e5b0);transition:width 0.4s ease}
.progress-text{position:absolute;top:0;left:0;width:100%;height:100%;display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:bold;color:#fff;text-shadow:0 1px 3px #000}
</style>
</head>
<body>
<header>
<h1>🎵 Khmer AI Song Cover Pro</h1>
<small>AI Khmer Music & Video Studio</small>
<button id="installBtn" class="install-btn" onclick="installApp()">📲 ដំឡើងកម្មវិធីលើទូរស័ព្ទ (Install App)</button>
</header>

<main>
<section class="card">
<h2>01 - AI សរសេរបទចម្រៀងស្វ័យប្រវត្តិ</h2>
<label>ចំណងជើងបទចម្រៀង (អាចទុកទទេ)</label>
<input id="title" placeholder="AI អាចបង្កើតចំណងជើងឱ្យ">

<label>ប្រធានបទចម្រៀង</label>
<select id="topic">
<option>ស្នេហា និងការបែកបាក់</option>
<option>ជីវិតគ្រួសារ</option>
<option>ជីវិតស្រុកស្រែ</option>
<option>ការតស៊ូក្នុងជីវិត</option>
<option>ការនឹករលឹកស្រុកកំណើត</option>
<option>បទអបអរសាទរ និងកម្សាន្ត</option>
</select>

<label>ប្រភេទភ្លេង</label>
<select id="style">
<option>Khmer Pop</option>
<option>បទមនោសញ្ចេតនា</option>
<option>ភ្លេងប្រពៃណីខ្មែរ</option>
<option>Dance Music</option>
<option>Slow Rock</option>
</select>

<label>សំឡេងច្រៀង</label>
<select id="voice">
<option value="male">ប្រុស</option>
<option value="female">ស្រី</option>
<option value="duet">ប្រុស និងស្រី</option>
</select>

<button id="writeBtn" onclick="generateSong()">✍️ AI សរសេរបទចម្រៀង</button>
<div class="progress-wrap" id="songProgressWrap">
  <div class="progress-bar" id="songProgressBar"></div>
  <div class="progress-text" id="songProgressText">0%</div>
</div>
<p id="songStatus"></p>

<label>អត្ថបទចម្រៀង ឬអត្ថបទនិទាន</label>
<textarea id="lyrics" placeholder="បទចម្រៀង ឬអត្ថបទនឹងបង្ហាញនៅទីនេះ..."></textarea>
<button class="secondary" onclick="copyLyrics()">📋 ចម្លងអត្ថបទ</button>
<button type="button" id="ttsBtn" style="margin-top:10px;background:#8b5cf6;color:white;">🔊 បង្កើតសំឡេងខ្មែរ (AI Voice)</button>
<div id="ttsBox" style="display:none;margin-top:10px;">
  <audio id="ttsAudio" controls style="width:100%;"></audio>
  <a id="ttsDownload" class="download-btn" download="khmer_voice.mp3" style="margin-top:8px;">⬇️ ទាញយកសំឡេង MP3</a>
</div>
<button class="secondary" onclick="openSuno()">🎵 ចម្លងអត្ថបទ & បើក Suno AI</button>
</section>
<section class="card">
<h2>02 - បញ្ចូលរូបភាព និងបទចម្រៀងបង្កើតវីដេអូ</h2>
<label>១. បញ្ចូលរូបភាព (១ ឬច្រើនសន្លឹក)</label>
<input type="file" id="images" accept="image/*" multiple>

<label>២. បញ្ចូលបទចម្រៀង (MP3 / WAV ដែលមានរួចហើយ)</label>
<input type="file" id="audio" accept="audio/*">

<label>៣. ទំហំវីដេអូ</label>
<select id="ratio">
<option value="9:16">បញ្ឈរ 9:16 (TikTok / Reels)</option>
<option value="16:9">ផ្ដេក 16:9 (YouTube)</option>
<option value="1:1">ការ៉េ 1:1 (Facebook)</option>
</select>

<label>៤. ប្រភេទចលនាវីដេអូ</label>
<select id="motion">
<option value="static">រូបភាពនឹង (លឿនបំផុត - ណែនាំ)</option>
<option value="zoom">ពង្រីករូបភាពយឺតៗ (Slow Zoom)</option>
</select>

<button id="renderBtn" onclick="createVideo()">🎬 បង្កើតវីដេអូពេញបទ</button>
<div class="progress-wrap" id="videoProgressWrap">
  <div class="progress-bar" id="videoProgressBar"></div>
  <div class="progress-text" id="videoProgressText">0%</div>
</div>
<p id="status"></p>
</section>

<section class="card">
<h2>03 - លទ្ធផលវីដេអូ</h2>
<div id="resultBox"><small>មិនទាន់មានលទ្ធផល</small></div>
</section>
</main>

<script>
let deferredPrompt = null;
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredPrompt = e;
});

async function installApp() {
  if (deferredPrompt) {
    deferredPrompt.prompt();
    await deferredPrompt.userChoice;
    deferredPrompt = null;
  } else {
    alert("ចុចត្រង់ចំណុច ៣ (⋮) ខាងលើស្ដាំនៃ Chrome រួចជ្រើសរើស 'Add to Home screen' ឬ 'Install app'");
  }
}

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}

async function generateSong() {
  const btn = document.getElementById("writeBtn");
  const status = document.getElementById("songStatus");
  const wrap = document.getElementById("songProgressWrap");
  const bar = document.getElementById("songProgressBar");
  const txt = document.getElementById("songProgressText");

  btn.disabled = true;
  wrap.style.display = "block";
  bar.style.width = "35%";
  txt.textContent = "35%";
  status.style.color = "#39e5b0";
  status.textContent = "កំពុងឱ្យ AI និពន្ធបទចម្រៀង...";

  try {
    const res = await fetch("/api/write-song", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: document.getElementById("title").value,
        topic: document.getElementById("topic").value,
        style: document.getElementById("style").value,
        voice: document.getElementById("voice").value
      })
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || "បរាជ័យ");

    bar.style.width = "100%";
    txt.textContent = "100%";
    document.getElementById("lyrics").value = data.lyrics;
    status.textContent = "✅ សរសេរបទចម្រៀងរួចរាល់!";
  } catch (err) {
    status.style.color = "#ff6b6b";
    status.textContent = "បញ្ហា៖ " + err.message;
  } finally {
    btn.disabled = false;
  }
}

function copyLyrics() {
  const text = document.getElementById("lyrics").value.trim();
  if (!text) return alert("មិនទាន់មានអត្ថបទសម្រាប់ចម្លងទេ");
  navigator.clipboard.writeText(text);
  alert("✅ បានចម្លងអត្ថបទចម្រៀងរួចរាល់!");
}

function openSuno() {
  const text = document.getElementById("lyrics").value.trim();
  if (text) navigator.clipboard.writeText(text);
  window.open("https://suno.com/create", "_blank");
}

document.getElementById("ttsBtn").addEventListener("click", async () => {
  const text = document.getElementById("lyrics").value.trim();
  const voice = document.getElementById("voice").value;
  const status = document.getElementById("songStatus");
  if (!text) return alert("សូមសរសេរ ឬបង្កើតអត្ថបទជាមុនសិន!");

  const btn = document.getElementById("ttsBtn");
  btn.disabled = true;
  status.style.color = "#39e5b0";
  status.textContent = "🔊 កំពុងបង្កើតសំឡេងខ្មែរ...";

  try {
    const res = await fetch("/api/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, voice })
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || "បរាជ័យ");

    const box = document.getElementById("ttsBox");
    const audio = document.getElementById("ttsAudio");
    const dl = document.getElementById("ttsDownload");
    audio.src = data.url;
    dl.href = data.url;
    box.style.display = "block";
    audio.play();
    status.textContent = "✅ បង្កើតសំឡេងរួចរាល់!";
  } catch (err) {
    status.style.color = "#ff6b6b";
    status.textContent = "បញ្ហាសំឡេង៖ " + err.message;
  } finally {
    btn.disabled = false;
  }
});

async function createVideo() {
  const images = document.getElementById("images").files;
  const audio = document.getElementById("audio").files[0];
  const ratio = document.getElementById("ratio").value;
  const motion = document.getElementById("motion").value;
  const status = document.getElementById("status");
  const btn = document.getElementById("renderBtn");
  const wrap = document.getElementById("videoProgressWrap");
  const bar = document.getElementById("videoProgressBar");
  const txt = document.getElementById("videoProgressText");

  if (!images.length) return alert("សូមជ្រើសរើសរូបភាពយ៉ាងតិច ១ សន្លឹក!");
  if (!audio) return alert("សូមជ្រើសរើសឯកសារបទចម្រៀង (MP3 / WAV)!");

  btn.disabled = true;
  wrap.style.display = "block";
  bar.style.width = "5%";
  txt.textContent = "5%";
  status.style.color = "#39e5b0";
  status.textContent = "កំពុងបញ្ជូនឯកសារទៅ Server...";

  const fd = new FormData();
  for (const img of images) fd.append("images", img);
  fd.append("audio", audio);
  fd.append("ratio", ratio);
  fd.append("motion", motion);

  try {
    const res = await fetch("/api/create-video", { method: "POST", body: fd });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || "បរាជ័យ");

    const jobId = data.jobId;
    const timer = setInterval(async () => {
      try {
        const pRes = await fetch("/api/job/" + jobId);
        const job = await pRes.json();
        bar.style.width = (job.progress || 10) + "%";
        txt.textContent = (job.progress || 10) + "%";
        status.textContent = job.message || "កំពុងដំណើរការ...";

        if (job.status === "done") {
          clearInterval(timer);
          btn.disabled = false;
          document.getElementById("resultBox").innerHTML =
            '<video controls src="' + job.videoUrl + '"></video>' +
            '<a class="download-btn" href="' + job.videoUrl + '" download="khmer_song_video.mp4">⬇️ ទាញយកវីដេអូ MP4</a>';
        } else if (job.status === "error") {
          clearInterval(timer);
          btn.disabled = false;
          status.style.color = "#ff6b6b";
          status.textContent = "បញ្ហា៖ " + job.error;
        }
      } catch (_) {}
    }, 2000);
  } catch (err) {
    btn.disabled = false;
    status.style.color = "#ff6b6b";
    status.textContent = "បញ្ហា៖ " + err.message;
  }
}
</script>
</body>
</html>`);
});

// ==================================
// API ROUTES
// ==================================

app.post("/api/write-song", async (req, res) => {
  try {
    const lyrics = await writeKhmerSong(req.body || {});
    res.json({ success: true, lyrics });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/tts", async (req, res) => {
  try {
    const { text, voice } = req.body || {};
    if (!text) return res.status(400).json({ success: false, error: "គ្មានអត្ថបទ" });

    const cleanText = text.replace(/\[.*?\]/g, "").trim().slice(0, 3000);
    const voiceName = voice === "female" ? "km-KH-SreymomNeural" : "km-KH-PisethNeural";
    const outFile = "voice_" + Date.now() + ".mp3";
    const outPath = path.join(OUTPUT_DIR, outFile);

    const tts = new MsEdgeTTS();
    await tts.setMetadata(voiceName, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const { audioStream } = tts.toStream(cleanText);

    await new Promise((resolve, reject) => {
      const ws = fs.createWriteStream(outPath);
      audioStream.pipe(ws);
      ws.on("finish", resolve);
      ws.on("error", reject);
    });

    res.json({ success: true, url: "/outputs/" + outFile });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post(
  "/api/create-video",
  upload.fields([
    { name: "images", maxCount: 20 },
    { name: "audio", maxCount: 1 }
  ]),
  async (req, res) => {
    const imageFiles = req.files?.images || [];
    const audioFile = req.files?.audio?.[0];

    if (!imageFiles.length || !audioFile) {
      cleanupFiles([...imageFiles.map((f) => f.path), audioFile?.path]);
      return res.status(400).json({ success: false, error: "សូមបញ្ចូលរូបភាព និងសំឡេង" });
    }

    const jobId = "job_" + Date.now();
    const outFile = jobId + ".mp4";
    const outPath = path.join(OUTPUT_DIR, outFile);
    const ratio = req.body.ratio || "9:16";
    const motion = req.body.motion || "static";

    jobs.set(jobId, { status: "processing", progress: 10, message: "កំពុងរៀបចំឯកសារ..." });
    res.json({ success: true, jobId });

    (async () => {
      const tempFiles = [...imageFiles.map((f) => f.path), audioFile.path];
      try {
        const duration = await getAudioDurationSec(audioFile.path);
        const [w, h] = ratio === "16:9" ? [1280, 720] : ratio === "1:1" ? [720, 720] : [720, 1280];

        const args = ["-y"];
        const perImg = duration / imageFiles.length;

        if (imageFiles.length === 1) {
          args.push("-loop", "1", "-i", imageFiles[0].path);
        } else {
          const listPath = path.join(UPLOAD_DIR, jobId + "_list.txt");
          tempFiles.push(listPath);
          let listContent = "";
          for (const img of imageFiles) {
            listContent += `file '${img.path.replace(/'/g, "'\\''")}'\nduration ${perImg.toFixed(2)}\n`;
          }
          listContent += `file '${imageFiles[imageFiles.length - 1].path.replace(/'/g, "'\\''")}'\n`;
          fs.writeFileSync(listPath, listContent);
          args.push("-f", "concat", "-safe", "0", "-i", listPath);
        }

        args.push("-i", audioFile.path);

        let vf = `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black,format=yuv420p`;
        if (motion === "zoom" && imageFiles.length === 1) {
          const totalFrames = Math.ceil(duration * 24);
          vf = `scale=${w * 2}:${h * 2}:force_original_aspect_ratio=decrease,pad=${w * 2}:${h * 2}:(ow-iw)/2:(oh-ih)/2:black,zoompan=z='min(zoom+0.0005,1.15)':d=${totalFrames}:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=${w}x${h},format=yuv420p`;
        }

        args.push(
          "-vf", vf,
          "-c:v", "libx264",
          "-preset", "ultrafast",
          "-crf", "26",
          "-r", "24",
          "-c:a", "aac",
          "-b:a", "128k",
          "-shortest",
          "-movflags", "+faststart",
          outPath
        );

        await runFfmpegWithProgress(args, jobId, duration);
        jobs.set(jobId, {
          status: "done",
          progress: 100,
          message: "✅ បង្កើតវីដេអូរួចរាល់!",
          videoUrl: "/outputs/" + outFile
        });
      } catch (err) {
        jobs.set(jobId, { status: "error", progress: 0, error: err.message });
      } finally {
        cleanupFiles(tempFiles);
      }
    })();
  }
);

app.get("/api/job/:id", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ status: "error", error: "រកមិនឃើញការងារ" });
  res.json(job);
});

app.listen(PORT, "0.0.0.0", () => {
  console.log("Khmer AI Song Cover Pro running on port " + PORT);
});
                                            
