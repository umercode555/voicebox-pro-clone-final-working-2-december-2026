// Voicebox Pro — frontend application logic (no framework, no build step).

const state = {
  refFile: null,
  scriptFiles: [],
  jobs: [],
  currentJobId: null,
  eventSource: null,
  rowTimers: new Map(),   // script_id -> intervalId (live "Xs" while running)
  jobTimer: null,         // intervalId for the header elapsed clock
  loggedSignatures: new Map(), // script_id -> last-logged "status:timestamp" (dedup SSE replays)
  typedCount: 0,
};

function formatDuration(totalSeconds) {
  const s = Math.max(0, Math.round(totalSeconds));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, "0")}`;
}

const el = (id) => document.getElementById(id);

function icons() { lucide.createIcons(); }

// ---------------------------------------------------------------------------
// Toasts
// ---------------------------------------------------------------------------

function toast(message, type = "info") {
  const iconMap = { success: "check-circle-2", error: "alert-circle", info: "info" };
  const colorMap = { success: "text-emerald-400", error: "text-rose-400", info: "text-accent" };
  const container = el("toast-container");
  const node = document.createElement("div");
  node.className = "toast";
  node.innerHTML = `
    <i data-lucide="${iconMap[type]}" class="w-4 h-4 ${colorMap[type]} shrink-0 mt-0.5"></i>
    <p class="text-sm text-zinc-200 leading-snug">${escapeHtml(message)}</p>
  `;
  container.appendChild(node);
  icons();
  setTimeout(() => {
    node.classList.add("exiting");
    setTimeout(() => node.remove(), 160);
  }, 4000);
}

function escapeHtml(str) {
  const d = document.createElement("div");
  d.textContent = str;
  return d.innerHTML;
}

// ---------------------------------------------------------------------------
// Connection badge
// ---------------------------------------------------------------------------

async function loadStatus() {
  try {
    const res = await fetch("/api/status");
    const data = await res.json();
    const badge = el("connection-badge");
    const isCustom = data.endpoint !== "ResembleAI/chatterbox-turbo-demo";
    const isAuthed = data.connection.startsWith("Authenticated") || isCustom;
    badge.innerHTML = `
      <span class="w-1.5 h-1.5 rounded-full ${isAuthed ? 'bg-emerald-400' : 'bg-amber-400'} shrink-0"></span>
      <span class="truncate">${escapeHtml(data.connection)}</span>
    `;
  } catch {
    el("connection-badge").innerHTML = `
      <span class="w-1.5 h-1.5 rounded-full bg-rose-400 shrink-0"></span>
      <span class="truncate">Backend unreachable</span>
    `;
  }
}

// ---------------------------------------------------------------------------
// Upload zone wiring
// ---------------------------------------------------------------------------

function wireDropzone(zoneId, inputId, onFiles) {
  const zone = el(zoneId);
  const input = el(inputId);
  zone.addEventListener("click", () => input.click());
  input.addEventListener("change", () => onFiles([...input.files]));
  ["dragenter", "dragover"].forEach((evt) =>
    zone.addEventListener(evt, (e) => { e.preventDefault(); zone.classList.add("drag-active"); })
  );
  ["dragleave", "drop"].forEach((evt) =>
    zone.addEventListener(evt, (e) => { e.preventDefault(); zone.classList.remove("drag-active"); })
  );
  zone.addEventListener("drop", (e) => onFiles([...e.dataTransfer.files]));
}

wireDropzone("ref-dropzone", "ref-input", (files) => {
  if (!files.length) return;
  state.refFile = files[0];
  el("ref-empty").classList.add("hidden");
  el("ref-filled").classList.remove("hidden");
  el("ref-filled").classList.add("flex");
  el("ref-filename").textContent = files[0].name;
  updateSubmitState();
});

el("ref-clear").addEventListener("click", (e) => {
  e.stopPropagation();
  state.refFile = null;
  el("ref-input").value = "";
  el("ref-empty").classList.remove("hidden");
  el("ref-filled").classList.add("hidden");
  el("ref-filled").classList.remove("flex");
  updateSubmitState();
});

wireDropzone("scripts-dropzone", "scripts-input", (files) => {
  if (!files.length) return;
  state.scriptFiles.push(...files);
  renderScriptFileList();
  updateSubmitState();
});

// ---------------------------------------------------------------------------
// Scripts source tabs: "Upload files" vs "Write text"
// ---------------------------------------------------------------------------

function setSourceTab(tab) {
  el("src-tab-upload").classList.toggle("active", tab === "upload");
  el("src-tab-type").classList.toggle("active", tab === "type");
  el("src-upload").classList.toggle("hidden", tab !== "upload");
  el("src-type").classList.toggle("hidden", tab !== "type");
}
el("src-tab-upload").addEventListener("click", () => setSourceTab("upload"));
el("src-tab-type").addEventListener("click", () => setSourceTab("type"));

el("type-textarea").addEventListener("input", (e) => {
  el("type-count").textContent = e.target.value.length;
});

el("type-add-btn").addEventListener("click", () => {
  const textarea = el("type-textarea");
  const text = textarea.value.trim();
  if (!text) {
    toast("Write something first.", "error");
    return;
  }
  state.typedCount += 1;
  const name = `Typed script ${state.typedCount}.txt`;
  const file = new File([text], name, { type: "text/plain" });
  Object.defineProperty(file, "isTyped", { value: true });
  state.scriptFiles.push(file);
  textarea.value = "";
  el("type-count").textContent = "0";
  renderScriptFileList();
  updateSubmitState();
  toast("Added to batch.", "success");
});

function renderScriptFileList() {
  const container = el("scripts-list");
  if (!state.scriptFiles.length) {
    container.innerHTML = "";
    return;
  }
  container.innerHTML = state.scriptFiles.map((f, i) => `
    <div class="flex items-center gap-2.5 px-3 py-2 rounded-lg bg-surface border border-border">
      <i data-lucide="${f.isTyped ? 'pencil-line' : 'file-text'}" class="w-3.5 h-3.5 ${f.isTyped ? 'text-accent' : 'text-zinc-500'} shrink-0"></i>
      <span class="text-sm text-zinc-300 truncate flex-1">${escapeHtml(f.name)}</span>
      <span class="text-xs text-zinc-600 shrink-0">${(f.size / 1024).toFixed(f.size < 1024 ? 1 : 0)} KB</span>
      <button data-idx="${i}" class="remove-script-file w-5 h-5 rounded hover:bg-zinc-800 flex items-center justify-center shrink-0">
        <i data-lucide="x" class="w-3 h-3 text-zinc-500"></i>
      </button>
    </div>
  `).join("");
  icons();
  container.querySelectorAll(".remove-script-file").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.scriptFiles.splice(Number(btn.dataset.idx), 1);
      renderScriptFileList();
      updateSubmitState();
    });
  });
}

function updateSubmitState() {
  el("submit-job-btn").disabled = !(state.refFile && state.scriptFiles.length);
}

// ---------------------------------------------------------------------------
// Job submission
// ---------------------------------------------------------------------------

el("submit-job-btn").addEventListener("click", async () => {
  const btn = el("submit-job-btn");
  btn.disabled = true;
  btn.innerHTML = `<i data-lucide="loader-2" class="w-4 h-4 spin"></i><span>Extracting scripts…</span>`;
  icons();

  const form = new FormData();
  form.append("ref_audio", state.refFile);
  state.scriptFiles.forEach((f) => form.append("scripts", f));

  try {
    const res = await fetch("/api/jobs", { method: "POST", body: form });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ detail: res.statusText }));
      throw new Error(err.detail || "Failed to create job");
    }
    const job = await res.json();
    toast(`Batch started — ${job.scripts.length} script(s) queued.`, "success");
    state.refFile = null;
    state.scriptFiles = [];
    el("ref-input").value = "";
    el("scripts-input").value = "";
    el("ref-empty").classList.remove("hidden");
    el("ref-filled").classList.add("hidden");
    renderScriptFileList();
    await refreshJobList();
    openJob(job.id);
  } catch (err) {
    toast(err.message, "error");
  } finally {
    btn.disabled = false;
    btn.innerHTML = `<i data-lucide="zap" class="w-4 h-4"></i><span>Generate</span>`;
    updateSubmitState();
    icons();
  }
});

el("new-job-btn").addEventListener("click", () => {
  closeJobStream();
  state.currentJobId = null;
  setActiveJobRow(null);
  showView("new");
});

// ---------------------------------------------------------------------------
// Job list (sidebar)
// ---------------------------------------------------------------------------

async function refreshJobList() {
  const list = el("job-list");
  if (!state.jobs.length) {
    list.innerHTML = `<div class="skeleton h-8 mb-1"></div><div class="skeleton h-8 mb-1"></div><div class="skeleton h-8"></div>`;
  }
  try {
    const res = await fetch("/api/jobs");
    state.jobs = await res.json();
    renderJobList();
    if (!state.currentJobId && !state.jobs.length) {
      showView("empty");
    }
  } catch {
    list.innerHTML = `<p class="text-xs text-zinc-600 px-2 py-4 text-center">Couldn't load history</p>`;
  }
}

function renderJobList() {
  const list = el("job-list");
  if (!state.jobs.length) {
    list.innerHTML = `<p class="text-xs text-zinc-600 px-2 py-4 text-center">No runs yet</p>`;
    return;
  }
  list.innerHTML = state.jobs.map((job) => {
    const done = job.scripts.filter((s) => s.status === "done").length;
    const label = job.files_summary?.[0]?.filename || "Untitled run";
    return `
      <div class="job-list-item ${job.id === state.currentJobId ? 'active' : ''}" data-job-id="${job.id}">
        <i data-lucide="${statusIcon(job.status)}" class="w-3.5 h-3.5 ${statusIconColor(job.status)} shrink-0"></i>
        <span class="truncate flex-1">${escapeHtml(label)}</span>
        <span class="text-[11px] text-zinc-600 shrink-0">${done}/${job.scripts.length}</span>
      </div>
    `;
  }).join("");
  icons();
  list.querySelectorAll(".job-list-item").forEach((row) => {
    row.addEventListener("click", () => openJob(row.dataset.jobId));
  });
}

function setActiveJobRow(jobId) {
  document.querySelectorAll(".job-list-item").forEach((row) => {
    row.classList.toggle("active", row.dataset.jobId === jobId);
  });
}

function statusIcon(status) {
  return {
    queued: "clock", running: "loader-2", completed: "check-circle-2",
    partial: "alert-triangle", failed: "x-circle", stopped: "square",
    interrupted: "alert-triangle",
  }[status] || "circle";
}
function statusIconColor(status) {
  return {
    queued: "text-zinc-500", running: "text-accent spin", completed: "text-emerald-400",
    partial: "text-amber-400", failed: "text-rose-400", stopped: "text-rose-400",
    interrupted: "text-orange-400",
  }[status] || "text-zinc-500";
}

// ---------------------------------------------------------------------------
// Job detail view
// ---------------------------------------------------------------------------

function showView(name) {
  el("view-new").classList.toggle("hidden", name !== "new");
  el("view-job").classList.toggle("hidden", name !== "job");
  el("view-job").classList.toggle("flex", name === "job");
  el("view-empty").classList.toggle("hidden", name !== "empty");
  el("view-empty").classList.toggle("flex", name === "empty");
}

function closeJobStream() {
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
  state.rowTimers.forEach((t) => clearInterval(t));
  state.rowTimers.clear();
  state.loggedSignatures.clear();
  if (state.jobTimer) { clearInterval(state.jobTimer); state.jobTimer = null; }
}

async function openJob(jobId) {
  closeJobStream();
  state.currentJobId = jobId;
  setActiveJobRow(jobId);
  showView("job");
  el("log-panel").innerHTML = "";

  const res = await fetch(`/api/jobs/${jobId}`);
  const job = await res.json();
  renderJob(job);

  state.eventSource = new EventSource(`/api/jobs/${jobId}/events`);
  state.eventSource.onmessage = (e) => {
    const event = JSON.parse(e.data);
    if (event.type === "job_update") {
      renderJob(event.job);
      updateSidebarJob(event.job);
    } else if (event.type === "stage") {
      appendStageLog(event.message);
    } else if (event.type === "script_update") {
      const sig = `${event.script.status}:${event.script.finished_at || event.script.started_at || ""}:${event.script.stage || ""}`;
      if (state.loggedSignatures.get(event.script.id) !== sig) {
        state.loggedSignatures.set(event.script.id, sig);
        appendLog(event.script);
      }
      updateScriptRow(event.script);
      const job = state.jobs.find((j) => j.id === event.job_id);
      if (job) {
        const idx = job.scripts.findIndex((s) => s.id === event.script.id);
        if (idx !== -1) job.scripts[idx] = event.script;
        updateProgress(job);
        updateSidebarJob(job);
      }
    }
  };
}

function updateSidebarJob(job) {
  const idx = state.jobs.findIndex((j) => j.id === job.id);
  if (idx !== -1) state.jobs[idx] = job;
  else state.jobs.unshift(job);
  renderJobList();
}

function renderJob(job) {
  el("job-title").textContent = job.files_summary?.map((f) => f.filename).join(", ") || "Run";

  const badge = el("job-status-badge");
  badge.className = `status-badge ${job.status}`;
  badge.innerHTML = `<span class="dot"></span>${job.status}`;

  el("job-stop-btn").classList.toggle("hidden", job.status !== "running");
  el("job-retry-btn").classList.toggle("hidden", !job.scripts.some((s) => s.status === "failed") || job.status === "running");
  const resumable = ["interrupted", "stopped", "partial"];
  el("job-resume-btn").classList.toggle("hidden", !(resumable.includes(job.status) && job.scripts.some((s) => s.status !== "done")));

  if (job.stop_reason) {
    el("stop-reason").classList.remove("hidden");
    el("stop-reason").innerHTML = `<i data-lucide="alert-triangle" class="w-3.5 h-3.5"></i> ${escapeHtml(job.stop_reason)}`;
  } else {
    el("stop-reason").classList.add("hidden");
  }

  updateProgress(job);
  renderScriptsTable(job);
  updateJobTimer(job);
  icons();
}

function updateJobTimer(job) {
  if (state.jobTimer) { clearInterval(state.jobTimer); state.jobTimer = null; }
  const label = el("job-elapsed");
  if (!job.started_at) { label.classList.add("hidden"); return; }
  label.classList.remove("hidden");

  const startMs = new Date(job.started_at).getTime();
  const endMs = job.finished_at ? new Date(job.finished_at).getTime() : null;

  const render = () => {
    const end = endMs ?? Date.now();
    label.innerHTML = `<i data-lucide="timer" class="w-3 h-3 inline -mt-0.5 mr-1"></i>${formatDuration((end - startMs) / 1000)}`;
  };
  render();
  icons();
  if (job.status === "running" && !endMs) {
    state.jobTimer = setInterval(() => { render(); icons(); }, 1000);
  }
}

function updateProgress(job) {
  const done = job.scripts.filter((s) => s.status === "done").length;
  const total = job.scripts.length;
  const pct = total ? Math.round((done / total) * 100) : 0;
  el("progress-label").textContent = `${done} / ${total} scripts`;
  el("progress-percent").textContent = `${pct}%`;
  el("progress-bar").style.width = `${pct}%`;
}

function renderScriptsTable(job) {
  const body = el("scripts-table-body");
  body.innerHTML = job.scripts.map((s) => scriptRowHtml(job.id, s)).join("");
  icons();
  wireScriptRowButtons(job.id);
  job.scripts.forEach((s) => startRowTimerIfNeeded(s));
}

function stopRowTimer(scriptId) {
  const t = state.rowTimers.get(scriptId);
  if (t) { clearInterval(t); state.rowTimers.delete(scriptId); }
}

function startRowTimerIfNeeded(script) {
  stopRowTimer(script.id);
  if (script.status !== "running" || !script.started_at) return;
  const tick = () => {
    const row = document.querySelector(`tr[data-script-id="${script.id}"] .row-timer`);
    if (!row) { stopRowTimer(script.id); return; }
    const elapsed = (Date.now() - new Date(script.started_at).getTime()) / 1000;
    row.textContent = formatDuration(elapsed);
  };
  tick();
  state.rowTimers.set(script.id, setInterval(tick, 1000));
}

function scriptRowHtml(jobId, s) {
  return `
    <tr class="script-row" data-script-id="${s.id}">
      <td class="px-6 py-2.5 text-zinc-600 text-xs">${s.index}</td>
      <td class="px-3 py-2.5 text-zinc-300 max-w-md truncate" title="${escapeHtml(s.text)}">${escapeHtml(s.text.slice(0, 90))}${s.text.length > 90 ? '…' : ''}</td>
      <td class="px-3 py-2.5 text-zinc-500 text-xs truncate">${escapeHtml(s.source_file)}</td>
      <td class="px-3 py-2.5">${scriptStatusBadge(s)}</td>
      <td class="px-3 py-2.5 text-right">${scriptRowActions(jobId, s)}</td>
    </tr>
  `;
}

function scriptStatusBadge(s) {
  const map = {
    pending: ['<i data-lucide="circle" class="w-3.5 h-3.5 text-zinc-600"></i>', "text-zinc-500"],
    running: ['<i data-lucide="loader-2" class="w-3.5 h-3.5 spin text-accent"></i>', "text-accent"],
    done: ['<i data-lucide="check-circle-2" class="w-3.5 h-3.5 text-emerald-400"></i>', "text-emerald-400"],
    failed: ['<i data-lucide="x-circle" class="w-3.5 h-3.5 text-rose-400"></i>', "text-rose-400"],
    interrupted: ['<i data-lucide="alert-triangle" class="w-3.5 h-3.5 text-orange-400"></i>', "text-orange-400"],
  };
  const [icon, color] = map[s.status] || map.pending;
  const label = s.status === "running" ? (s.stage || "running") : s.status;
  let timeBit = "";
  let waveform = "";
  if (s.status === "running") {
    timeBit = `<span class="row-timer font-mono text-zinc-500" data-started="${s.started_at || ""}">0:00</span>`;
    waveform = `<span class="wave-bars inline-flex items-end gap-[2px] h-3 ml-1.5 align-middle">
      <span class="wave-bar"></span><span class="wave-bar"></span><span class="wave-bar"></span><span class="wave-bar"></span>
    </span>`;
  } else if ((s.status === "done" || s.status === "failed") && s.duration_seconds != null) {
    timeBit = `<span class="font-mono text-zinc-600">${formatDuration(s.duration_seconds)}</span>`;
  }
  return `<span class="inline-flex items-center gap-1.5 text-xs ${color}">${icon}${escapeHtml(label)}${waveform}</span>${timeBit ? `<div class="mt-0.5 text-[11px]">${timeBit}</div>` : ""}`;
}

function scriptRowActions(jobId, s) {
  if (s.status === "done") {
    return `
      <div class="flex items-center justify-end gap-1.5">
        <audio controls preload="none" src="/api/jobs/${jobId}/audio/${s.id}" class="h-7 w-36 audio-player"></audio>
        <button data-download="${s.id}" class="btn-ghost !h-7 !px-2"><i data-lucide="download" class="w-3.5 h-3.5"></i></button>
      </div>`;
  }
  if (s.status === "failed") {
    return `<button data-retry="${s.id}" class="btn-ghost !h-7 !px-2"><i data-lucide="rotate-cw" class="w-3.5 h-3.5"></i></button>`;
  }
  return "";
}

function wireScriptRowButtons(jobId) {
  document.querySelectorAll("[data-download]").forEach((btn) => {
    btn.addEventListener("click", () => {
      window.location.href = `/api/jobs/${jobId}/download/${btn.dataset.download}`;
    });
  });
  document.querySelectorAll("[data-retry]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await fetch(`/api/jobs/${jobId}/retry`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `script_id=${btn.dataset.retry}`,
      });
      toast("Retrying script…", "info");
    });
  });
}

function updateScriptRow(script) {
  const row = document.querySelector(`tr[data-script-id="${script.id}"]`);
  if (!row) return;
  row.outerHTML = scriptRowHtml(state.currentJobId, script);
  icons();
  wireScriptRowButtons(state.currentJobId);
  startRowTimerIfNeeded(script);
}

function appendLog(script) {
  const panel = el("log-panel");
  const isTerminal = script.status === "done" || script.status === "failed";
  const time = (isTerminal ? script.finished_at : script.started_at) || new Date().toISOString();
  const t = new Date(time).toLocaleTimeString([], { hour12: false });
  const preview = script.text.length > 50 ? script.text.slice(0, 50) + "…" : script.text;

  let line = "";
  if (script.status === "running") {
    const stageLabel = script.stage || "synthesizing";
    line = `<span class="text-accent">●</span> ${escapeHtml(stageLabel.toLowerCase())} <span class="text-zinc-400">"${escapeHtml(preview)}"</span><span class="log-wave"><span></span><span></span><span></span></span>`;
  } else if (script.status === "done") {
    line = `<span class="text-emerald-400">✓</span> [${script.index}] done <span class="text-zinc-500">${formatDuration(script.duration_seconds || 0)}</span> <span class="text-zinc-600">— ${escapeHtml(preview)}</span>`;
  } else if (script.status === "failed") {
    line = `<span class="text-rose-400">✕</span> [${script.index}] failed — <span class="text-rose-400/80">${escapeHtml(script.error || "unknown error")}</span>`;
  }
  const entry = document.createElement("div");
  entry.className = "leading-relaxed";
  entry.innerHTML = `<span class="text-zinc-600">${t}</span>&nbsp;&nbsp;${line}`;
  panel.appendChild(entry);
  panel.scrollTop = panel.scrollHeight;
}

function appendStageLog(message) {
  const panel = el("log-panel");
  const t = new Date().toLocaleTimeString([], { hour12: false });
  const entry = document.createElement("div");
  entry.className = "leading-relaxed";
  entry.innerHTML = `<span class="text-zinc-600">${t}</span>&nbsp;&nbsp;<span class="text-indigo-300">◆</span> <span class="text-zinc-300">${escapeHtml(message)}</span><span class="log-wave"><span></span><span></span><span></span></span>`;
  panel.appendChild(entry);
  panel.scrollTop = panel.scrollHeight;
}

// ---------------------------------------------------------------------------
// Job-level actions
// ---------------------------------------------------------------------------

el("job-stop-btn").addEventListener("click", async () => {
  await fetch(`/api/jobs/${state.currentJobId}/stop`, { method: "POST" });
  toast("Stopping…", "info");
});

el("job-retry-btn").addEventListener("click", async () => {
  const res = await fetch(`/api/jobs/${state.currentJobId}/retry`, { method: "POST" });
  if (res.ok) toast("Retrying failed scripts…", "info");
  else toast((await res.json()).detail, "error");
});

el("job-resume-btn").addEventListener("click", async () => {
  const res = await fetch(`/api/jobs/${state.currentJobId}/resume`, { method: "POST" });
  if (res.ok) toast("Resuming…", "info");
  else toast((await res.json()).detail, "error");
});

el("job-download-btn").addEventListener("click", () => {
  window.location.href = `/api/jobs/${state.currentJobId}/download-all`;
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

(async function init() {
  icons();
  await loadStatus();
  await refreshJobList();
  if (!state.jobs.length) showView("new");
  else showView("new"); // land on "new batch" by default; user can click history
})();