import { ViewerSession, retryUntil, frameToken } from "./viewer-session.mjs";
(() => {
  const $ = (id) => document.getElementById(id);
  const text = (value, fallback = "—") => value === null || value === undefined || value === "" ? fallback : String(value);
  const setText = (id, value, fallback) => { $(id).textContent = text(value, fallback); };
  const show = (id, visible) => { $(id).hidden = !visible; };
  let mode = null;
  const ICONS = { day: "☀️", night: "🌙", goal: "🎯", build: "🏠", death: "💀", respawn: "✨", gather: "⛏️", tool: "🔧", hostile: "👾", explore: "🧭", home: "🛏️", fight: "🛡️", milestone: "🏆" };
  const compact = (n) => typeof n !== "number" ? "—" : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n);
  const ago = (iso) => {
    const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
    return s < 60 ? "now" : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`;
  };
  const el = (tag, className, content) => { const node = document.createElement(tag); if (className) node.className = className; if (content !== undefined) node.textContent = content; return node; };
  const glyph = (icon) => el("span", `glyph ${icon}`, ICONS[icon] || "•");

  // Panel tabs; the choice is a per-viewer convenience, so storage failures are fine.
  const panel = $("panel");
  function selectTab(name) {
    panel.dataset.active = name;
    document.querySelectorAll("[data-tab-button]").forEach((button) => button.setAttribute("aria-selected", String(button.dataset.tabButton === name)));
    if (name === "story") { $("storyUnseen").hidden = true; }
    if (name === "jobs") { $("jobsAlert").hidden = true; }
    if (name === "map") startMapPolling(); else stopMapPolling();
    try { localStorage.setItem("cobblebob.tab", name); } catch {}
  }
  document.querySelectorAll("[data-tab-button]").forEach((button) => button.addEventListener("click", () => {
    const name = button.dataset.tabButton;
    selectTab(name);
    // On a phone, picking a tool means managing: shrink the world so the panel gets the screen.
    if (name !== "live" && narrowScreen.matches && document.body.dataset.view !== "manage") {
      setScreenLayout("manage");
      window.scrollTo({ top: 0 });
    }
  }));
  let savedTab = null;
  try { savedTab = localStorage.getItem("cobblebob.tab"); } catch {}

  // Phones and tablets get two layouts: Watch puts the world first, Manage
  // shrinks it to a small preview. Desktop shows both side by side and ignores it.
  const narrowScreen = window.matchMedia("(max-width: 1000px)");
  function setScreenLayout(name) {
    document.body.dataset.view = name;
    document.querySelectorAll("#viewSwitch [data-view]").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.view === name)));
    try { localStorage.setItem("cobblebob.view", name); } catch {}
  }
  let savedLayout = null;
  try { savedLayout = localStorage.getItem("cobblebob.view"); } catch {}
  setScreenLayout(savedLayout === "manage" ? "manage" : "watch");
  document.querySelectorAll("#viewSwitch [data-view]").forEach((button) => button.addEventListener("click", () => {
    setScreenLayout(button.dataset.view);
    if (button.dataset.view === "watch") window.scrollTo({ top: 0 });
  }));
  $("stageExpand").addEventListener("click", () => { setScreenLayout("watch"); window.scrollTo({ top: 0 }); });

  // Desktop sidebar width: drag the handle, use arrow keys on it, or double-click to reset.
  const layoutGrid = document.querySelector(".layout"), panelResize = $("panelResize");
  const PANEL_WIDTH_KEY = "cobblebob.panelWidth";
  const panelBounds = () => [280, Math.max(320, Math.min(820, Math.round(layoutGrid.clientWidth * 0.6)))];
  let panelWidth = null, preferredPanelWidth = null;
  function setPanelWidth(px, remember) {
    const [min, max] = panelBounds();
    panelResize.setAttribute("aria-valuemin", String(min));
    panelResize.setAttribute("aria-valuemax", String(max));
    if (px === null) {
      panelWidth = preferredPanelWidth = null;
      layoutGrid.style.removeProperty("--panel-w");
      panelResize.setAttribute("aria-valuenow", String(panel.offsetWidth));
      try { localStorage.removeItem(PANEL_WIDTH_KEY); } catch {}
      return;
    }
    panelWidth = Math.round(Math.min(max, Math.max(min, px)));
    layoutGrid.style.setProperty("--panel-w", `${panelWidth}px`);
    panelResize.setAttribute("aria-valuenow", String(panelWidth));
    if (!remember) return;
    preferredPanelWidth = panelWidth;
    try { localStorage.setItem(PANEL_WIDTH_KEY, String(panelWidth)); } catch {}
  }
  {
    let stored = null;
    try { stored = Number(localStorage.getItem(PANEL_WIDTH_KEY)) || null; } catch {}
    preferredPanelWidth = stored;
    setPanelWidth(stored, false);
  }
  panelResize.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    panelResize.setPointerCapture(event.pointerId);
    panelResize.classList.add("dragging");
    document.body.classList.add("resizing");
  });
  panelResize.addEventListener("pointermove", (event) => {
    if (!panelResize.hasPointerCapture(event.pointerId)) return;
    setPanelWidth(panel.getBoundingClientRect().right - event.clientX - 8, false);
  });
  const endPanelDrag = () => {
    if (!panelResize.classList.contains("dragging")) return;
    panelResize.classList.remove("dragging");
    document.body.classList.remove("resizing");
    if (panelWidth !== null) setPanelWidth(panelWidth, true);
  };
  panelResize.addEventListener("pointerup", endPanelDrag);
  panelResize.addEventListener("lostpointercapture", endPanelDrag);
  panelResize.addEventListener("dblclick", () => setPanelWidth(null));
  panelResize.addEventListener("keydown", (event) => {
    const step = event.shiftKey ? 64 : 16, current = panel.offsetWidth;
    const [min, max] = panelBounds();
    const next = { ArrowLeft: current + step, ArrowRight: current - step, Home: max, End: min }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setPanelWidth(next, true);
  });
  // Fit the chosen width to the window, and restore it when the window grows back.
  window.addEventListener("resize", () => { if (preferredPanelWidth !== null) setPanelWidth(preferredPanelWidth, false); });

  const itemName = (name) => name.replace(/^minecraft:/, "").replace(/_/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
  // Reuse the viewer's bundled Minecraft artwork, including the texture aliases
  // for blocks such as stairs and slabs. Keep a visible fallback for newer items.
  const textureRoot = "/viewer/textures/1.21.4/";
  const itemTextures = new Map();
  const slotTextures = { hand: "sword", "off-hand": "shield", head: "helmet", torso: "chestplate", legs: "leggings", feet: "boots" };
  let lastGearState = {};
  let lastGearDetail = null;
  function itemIcon(name, slot, previous) {
    const key = name?.replace(/^minecraft:/, "");
    // These items use entity models rather than a flat inventory texture.
    const symbol = key === "shield" ? "🛡️" : key?.endsWith("_bed") ? "🛏️" : ["chest", "trapped_chest", "ender_chest", "barrel"].includes(key) ? "📦" : null;
    const texture = key ? symbol ? null : itemTextures.get(key) : `gui/sprites/container/slot/${slotTextures[slot]}.png`;
    const artwork = JSON.stringify([key ?? null, texture ?? null]);
    if (previous?.dataset.artwork === artwork) return previous;
    const icon = el("span", `item-icon${key ? "" : " item-icon-empty"}`);
    icon.dataset.artwork = artwork;
    icon.setAttribute("aria-hidden", "true");
    icon.append(el("span", "item-icon-fallback", symbol || (key ? "◇" : "")));
    if (texture) {
      const img = el("img");
      img.alt = "";
      img.width = 32;
      img.height = 32;
      img.addEventListener("load", () => icon.classList.add("item-icon-loaded"), { once: true });
      img.addEventListener("error", () => img.remove(), { once: true });
      img.src = textureRoot + texture;
      icon.append(img);
    }
    return icon;
  }
  fetch(textureRoot + "items_textures.json").then((response) => {
    if (!response.ok) throw new Error("Item artwork unavailable");
    return response.json();
  }).then((items) => {
    for (const item of items) {
      const texture = item.texture.replace(/^minecraft:/, "").replace(/^block\//, "blocks/").replace(/^item\//, "items/");
      if (/^(?:items|blocks)\/[a-z0-9_]+$/.test(texture)) itemTextures.set(item.name, `${texture}.png`);
    }
    renderGear(lastGearState);
    if (lastGearDetail) renderGearDetail(lastGearDetail);
  }).catch(() => {}); // Labels and fallback icons remain useful if artwork fails.

  const equipmentRows = new Map();
  const inventoryRows = new Map();
  function updateItem(value, name, slot, label) {
    const previous = value.firstElementChild;
    const icon = itemIcon(name, slot, previous);
    if (!previous) value.append(icon, el("span", "item-label", label));
    else {
      if (icon !== previous) value.replaceChild(icon, previous);
      if (value.lastElementChild.textContent !== label) value.lastElementChild.textContent = label;
    }
  }

  function renderGear(s) {
    lastGearState = s;
    const connected = s.connection?.connected === true;
    const equipment = connected ? s.equipment : null;
    const labels = { hand: "Main hand", "off-hand": "Off hand", head: "Helmet", torso: "Chest armor", legs: "Leggings", feet: "Boots" };
    for (const [slot, label] of Object.entries(labels)) {
      let row = equipmentRows.get(slot);
      if (!row) {
        row = el("div");
        row.append(el("dt", "", label), el("dd"));
        equipmentRows.set(slot, row);
      }
      const item = equipment?.[slot];
      const value = row.querySelector("dd");
      value.className = `equipment-item${item ? "" : " sub"}`;
      updateItem(value, item?.name, slot, !equipment ? "Unavailable" : item ? `${itemName(item.name)}${item.count > 1 ? ` ×${item.count}` : ""}` : "Empty");
    }
    // Keep loaded image nodes alive across status polls and count changes.
    const gearRoot = $("equipment");
    if (gearRoot.firstElementChild !== equipmentRows.get("hand")) gearRoot.replaceChildren(...equipmentRows.values());
    const inventory = connected ? s.inventory : null;
    setText("inventoryCount", inventory ? `${inventory.totalItems} items` : null);
    const items = inventory?.items || [];
    const inventoryRoot = $("inventoryItems");
    const names = new Set(items.map((item) => item.name));
    for (const [name, row] of inventoryRows) if (!names.has(name)) { row.remove(); inventoryRows.delete(name); }
    if (!items.length) {
      const message = inventory ? "Inventory is empty." : connected ? "Inventory data unavailable." : "Inventory unavailable while CobbleBob is offline.";
      if (inventoryRoot.textContent !== message) inventoryRoot.replaceChildren(el("li", "sub", message));
      return;
    }
    if (!inventoryRows.size) inventoryRoot.replaceChildren();
    items.forEach((item, index) => {
      let row = inventoryRows.get(item.name);
      if (!row) {
        row = el("li");
        row.append(el("span", "inventory-item"), el("b", "mono"));
        inventoryRows.set(item.name, row);
      }
      updateItem(row.firstElementChild, item.name, undefined, itemName(item.name));
      const count = `×${item.count}`;
      if (row.lastElementChild.textContent !== count) row.lastElementChild.textContent = count;
      if (inventoryRoot.children[index] !== row) inventoryRoot.insertBefore(row, inventoryRoot.children[index] || null);
    });
  }

  function toast(icon, label, message, kind = "") {
    const root = $("toasts");
    const node = el("div", `toast ${kind}`);
    const body = el("div");
    body.append(el("b", "", label), el("span", "", message));
    node.append(glyph(icon), body);
    root.prepend(node);
    while (root.children.length > 3) root.lastElementChild.remove();
    setTimeout(() => node.remove(), 6200);
  }

  // Story feed: newest first; entries newer than the last poll are "fresh".
  let lastStoryId = null;
  function renderStory(entries) {
    const list = $("story");
    const newest = entries.length ? entries[entries.length - 1].id : 0;
    // A restarted bot numbers its story from 1 again; treat that as a fresh start.
    const firstLoad = lastStoryId === null || newest < lastStoryId;
    const fresh = entries.filter((entry) => !firstLoad && entry.id > lastStoryId);
    if (entries.length === 0) { lastStoryId = 0; return; }
    list.replaceChildren(...entries.slice().reverse().map((entry) => {
      const row = el("li", entry.highlight ? "highlight" : "");
      if (fresh.includes(entry)) row.classList.add("fresh");
      row.append(glyph(entry.icon), el("span", "", entry.text), el("time", "", ago(entry.at)));
      row.lastChild.dateTime = entry.at;
      return row;
    }));
    for (const entry of fresh) if (entry.highlight) toast(entry.icon, entry.icon === "death" ? "Oof" : "Just now", entry.text, entry.icon === "death" ? "death-toast" : "");
    if (fresh.length && panel.dataset.active !== "story") $("storyUnseen").hidden = false;
    lastStoryId = newest;
  }

  // Lifetime stats and milestones; a milestone that flips to unlocked gets a toast.
  let unlocked = null;
  function renderWorld(world) {
    if (!world) return;
    $("dayChip").hidden = world.day === null;
    $("dayCount").textContent = `Day ${world.day ?? "—"}`;
    $("statDay").textContent = world.day ?? "—";
    $("statMined").textContent = compact(world.blocksMined);
    $("statKills").textContent = compact(world.mobsKilled);
    $("statDistance").textContent = typeof world.distanceKm === "number" ? `${compact(Math.round(world.distanceKm))} km` : "—";
    $("statBuilds").textContent = compact(world.buildsCompleted);
    $("statDeaths").textContent = compact(world.deaths);
    $("nemesis").hidden = !world.nemesis;
    $("nemesis").textContent = world.nemesis ? `Nemesis: the ${world.nemesis}. It has the most wins against CobbleBob.` : "";

    const milestones = world.milestones || [];
    const done = milestones.filter((m) => m.unlocked);
    $("milestoneCount").textContent = `${done.length}/${milestones.length}`;
    const ordered = done.concat(milestones.filter((m) => !m.unlocked).sort((a, b) => b.progress - a.progress));
    $("milestones").replaceChildren(...ordered.map((m) => {
      const item = el("li", `milestone${m.unlocked ? " unlocked" : ""}`);
      item.title = m.unlocked ? `${m.title}: unlocked` : `${m.title}: ${Math.round(m.progress * 100)}%`;
      const text = el("div");
      text.append(el("strong", "", m.title), el("small", "", m.description));
      if (!m.unlocked) { const bar = el("div", "mini"); const fill = el("i"); fill.style.width = `${Math.round(m.progress * 100)}%`; bar.append(fill); text.append(bar); }
      item.append(el("span", "medal", "🏆"), text);
      return item;
    }));
    const now = new Set(done.map((m) => m.id));
    if (unlocked !== null) for (const m of done) if (!unlocked.has(m.id)) toast("milestone", "Milestone unlocked", m.title, "milestone-toast");
    unlocked = now;
  }

  function applyMode(isPublic) {
    if (mode === isPublic) return;
    mode = isPublic;
    // The public listener only sends a redacted status; hide private panels.
    document.body.classList.toggle("public", isPublic);
    // On-demand cards (preview, last visit) stay hidden until they have content.
    document.querySelectorAll("[data-private]").forEach((el) => { el.hidden = isPublic || (el.hasAttribute("data-on-demand") && el.hidden); });
    document.querySelectorAll("[data-public]").forEach((el) => { el.hidden = !isPublic; });
    // The owner-only tabs do not exist on the public page.
    const allowed = isPublic ? ["live", "gear", "story", "stats"] : ["live", "jobs", "map", "gear", "story", "stats"];
    const wanted = savedTab ?? panel.dataset.active;
    savedTab = null;
    selectTab(allowed.includes(wanted) ? wanted : "live");
    if (!isPublic) { checkVisit(); viewerSession.setMode("3d"); }
    else {
      document.querySelector('#viewSwitch [data-view="manage"]').textContent = "Details";
      setView("follow");
      $("firstHelp").hidden = helpDismissed;
      $("viewerHelp").setAttribute("aria-expanded", String(!helpDismissed));
    }
  }

  // Minecraft-style icon row: 10 icons, each worth 2 points.
  function icons(id, value) {
    const root = $(id);
    if (root.children.length !== 10) root.replaceChildren(...Array.from({ length: 10 }, () => document.createElement("i")));
    const points = typeof value === "number" ? Math.max(0, Math.min(20, Math.round(value))) : 0;
    Array.from(root.children).forEach((icon, i) => {
      const left = points - i * 2;
      icon.className = left >= 2 ? "full" : left === 1 ? "half" : "";
    });
  }

  function badge(id, status) {
    const el = $(id);
    el.hidden = !status;
    if (status) { el.textContent = String(status).replace(/_/g, " "); el.className = `badge ${status}`; }
  }

  function duration(seconds) {
    if (typeof seconds !== "number") return null;
    const h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60);
    return h ? `${h}h ${m}m` : `${m}m`;
  }

  function setConnection(state, label) {
    $("connection").className = `pill pill-${state}`;
    $("connectionText").textContent = label;
  }

  // Freshness: when the dashboard can't be reached, or Bob is off the server,
  // everything still on screen is a retained reading. Say so, say how old it
  // is, and keep every control's availability in step with it.
  let reachable = false, botLive = false, lastReceivedAt = null, lastLiveAt = null;
  const clock = (ms) => new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" });
  const age = (ms) => Date.now() - ms < 3000 ? "just now" : `${span(Date.now() - ms)} ago`;
  function renderFreshness() {
    const staleServer = !reachable && lastReceivedAt !== null;
    const staleBot = staleServer || (reachable && !botLive);
    document.body.classList.toggle("stale-server", staleServer);
    document.body.classList.toggle("stale-bot", staleBot);
    $("dataAge").textContent = lastReceivedAt === null ? "never" : age(lastReceivedAt);
    $("connection").title = lastReceivedAt === null ? "No update received yet" : `Last update received at ${clock(lastReceivedAt)}`;
    if (!reachable) setConnection("wait", lastReceivedAt === null ? "Connecting…" : `Reconnecting… · data ${age(lastReceivedAt)}`);
    else setConnection(botLive ? "ok" : "down", botLive ? "Online" : lastLiveAt === null ? "Offline" : `Offline · live ${age(lastLiveAt)}`);
    const banner = $("staleBanner");
    banner.hidden = !staleBot;
    if (!staleBot) return;
    $("nowCard").dataset.state = "stale";
    $("nowState").textContent = "Last known";
    $("nowState").className = "now-state stale";
    const controls = mode === false ? " Controls are unavailable until it reconnects." : "";
    if (staleServer) {
      $("staleTitle").textContent = "Connection lost: showing last known state";
      $("staleDetail").textContent = `Nothing received for ${span(Date.now() - lastReceivedAt)} (last update at ${clock(lastReceivedAt)}). Anything marked Stale may no longer be true.${controls}`;
    } else {
      $("staleTitle").textContent = "CobbleBob is offline: showing last known state";
      $("staleDetail").textContent = `${lastLiveAt === null ? "He hasn't been connected to Minecraft since this page opened, so health, activity and surroundings may be from before he went offline." : `Health, activity and surroundings were last live at ${clock(lastLiveAt)}.`} Anything marked Stale may no longer be true.${controls}`;
    }
  }

  function render(s, requestStarted = Date.now()) {
    applyMode(Boolean(s.public));
    const connected = s.connection?.connected === true;
    reachable = true; botLive = connected; lastReceivedAt = Date.now();
    if (connected) lastLiveAt = lastReceivedAt;
    publicAvailable = { questions: connected && !!s.public && !!s.interactions?.questions, actions: connected && !!s.public && !!s.interactions?.actions };
    if (s.public) {
      const i = s.interactions || {};
      publicWhy = { questions: connected ? i.questionsReason ?? null : "offline", actions: connected ? i.actionsReason ?? null : "offline" };
      helloSharedUntil = retryUntil(requestStarted, Date.now(), i.helloCooldownMs);
      // Turns can be refused while hello and wave stay open (stricter threat policy).
      allowedActions = Array.isArray(i.allowedActions) ? i.allowedActions : null;
      sharedUntil = { questions: retryUntil(requestStarted, Date.now(), i.questionsCooldownMs), actions: retryUntil(requestStarted, Date.now(), i.actionsCooldownMs) };
      renderPublicStatus(s.status, connected);
    }
    updatePublicButtons();
    renderStory(s.story || []);
    renderWorld(s.world);
    renderGear(s);
    lastState = s;
    if (!s.public) { renderJobs(s.jobs); renderGearDetail(connected ? s.gear : null); }
    const self = s.self || {};
    const wasCommandConnected = commandConnected;
    commandConnected = connected && !s.public;
    if (commandConnected !== wasCommandConnected && !commandBusy) commandStatus.textContent = commandConnected ? "Ready for a task." : "CobbleBob is offline.";
    updateCommandButtons();
    if (!s.public) renderCommandReplies(s.recentChat || []);
    renderFreshness();

    icons("hearts", self.health); icons("food", self.hunger);
    setText("health", self.health); setText("hunger", self.hunger);
    setText("dimension", self.dimension?.replace(/^minecraft:/, "").replace(/_/g, " "));
    setText("time", self.timePhase);
    $("timeIcon").className = `time-icon ${self.timePhase || ""}`;
    viewerSession.update({ reachable: true, connected, running: s.viewer?.status === "running", session: s.viewer?.session ?? "unknown" });
    setText("viewerStatus", viewerSession.state);

    if (s.public) {
      setText("healthPublic", typeof self.health === "number" ? `${self.health} / 20` : null);
      setText("hungerPublic", typeof self.hunger === "number" ? `${self.hunger} / 20` : null);
      setText("dimensionPublic", $("dimension").textContent);
      setText("timePublic", self.timePhase);
      return;
    }

    const p = self.position;
    $("position").textContent = p ? `${Math.round(p.x)}, ${Math.round(p.y)}, ${Math.round(p.z)}` : "—";

    const activity = s.action?.label || s.background?.label;
    setText("action", activity, "Idle");
    setText("goal", s.goal?.description, "No active goal"); badge("goalStatus", s.goal?.status);
    setText("goalStep", s.goal?.currentStep); show("goalStep", Boolean(s.goal?.currentStep));
    setText("task", s.task?.objective, "No active task"); badge("taskStatus", s.task?.status);
    const phase = s.task?.phase ? `Phase: ${s.task.phase}${s.task.attempts > 1 ? ` · attempt ${s.task.attempts}` : ""}` : null;
    setText("taskPhase", phase); show("taskPhase", Boolean(phase));

    // Anything that needs the owner's eye leads the card, worst first.
    const attention = [];
    const stuck = ["failed", "blocked", "abandoned"];
    const build = s.buildProject;
    const world = s.worldProject;
    const buildBlocker = build ? build.blocker || build.lastBlockingReason : world?.blocker;
    if (buildBlocker) attention.push(["high", `Build stuck: ${buildBlocker}`, build ? `build:${build.id}` : null]);
    if (stuck.includes(s.goal?.status)) attention.push(["high", `Goal ${s.goal.status.replace(/_/g, " ")}${s.goal.description ? `: ${s.goal.description}` : ""}`, `goal:${s.goal.id}`]);
    if (stuck.includes(s.task?.status)) attention.push(["high", `Task ${s.task.status.replace(/_/g, " ")}${s.task.objective ? `: ${s.task.objective}` : ""}`, `task:${s.task.id}`]);
    if (typeof self.health === "number" && self.health <= 6) attention.push(["high", `Low health (${Math.round(self.health)} / 20)`]);
    if (typeof self.hunger === "number" && self.hunger <= 6) attention.push(["mid", `Hungry (${Math.round(self.hunger)} / 20)`]);

    const danger = s.danger;
    // hostileCount covers every loaded mob, so lead with the nearest one.
    const near = danger?.nearestHostile;
    const level = !danger ? "none" : !near || near.distance >= 24 ? "low" : near.distance >= 12 ? "mid" : "high";
    const threat = near ? `${near.type.replace(/_/g, " ")} ${Math.round(near.distance)} m away` : null;
    if (level === "high") attention.push(["high", `Threat: ${threat}`]);
    if (s.goal?.status === "paused" && !attention.length) attention.push(["mid", "Goal paused", `goal:${s.goal.id}`]);
    attention.sort((a, b) => (a[0] === "high" ? 0 : 1) - (b[0] === "high" ? 0 : 1));
    keyed($("attention"), JSON.stringify(attention), () => $("attention").replaceChildren(...attention.map(([severity, message, ref]) => {
      const row = el("li", severity);
      if (!ref) { row.textContent = message; return row; }
      row.append(problemLink(message, ref));
      return row;
    })));
    show("attention", attention.length > 0);

    const busy = Boolean(activity) && !/^(idle|standing by)$/i.test(activity);
    const working = busy || ["active", "running", "in_progress"].includes(s.task?.status);
    // A disconnected Bob is neither working nor idle; what's shown is his last known state.
    const nowState = !connected ? "stale" : attention.some(([severity]) => severity === "high") ? "problem" : attention.length ? "warn" : working ? "active" : "idle";
    $("nowCard").dataset.state = nowState;
    $("nowState").textContent = { stale: "Last known", problem: "Needs attention", warn: "Heads up", active: "Working", idle: "Idle" }[nowState];
    $("nowState").className = `now-state ${nowState}`;

    show("buildCard", Boolean(build || world));
    $("buildCard").classList.toggle("stuck", Boolean(buildBlocker));
    if (build) {
      const total = build.totalOperations || 0, done = build.verifiedOperations || 0;
      const pct = total ? Math.round((done / total) * 100) : 0;
      setText("buildName", (build.userGoal || build.structureType || "").replace(/_/g, " "));
      $("buildBar").style.width = `${pct}%`;
      setText("buildPct", total ? `${pct}%` : "");
      setText("buildDetail", `${build.phase?.label || build.status} · ${done}/${total} blocks`);
    } else if (world) {
      setText("buildName", String(world.kind).replace(/_/g, " "));
      $("buildBar").style.width = world.status === "completed" ? "100%" : "0%";
      setText("buildPct", world.status === "completed" ? "Done" : "");
      setText("buildDetail", text(world.phase?.label || world.status));
    }

    const llm = s.llmActivity || {};
    const llmEl = $("llm");
    llmEl.textContent = llm.thinking ? "Thinking…" : text(llm.state, "Standing by").replace(/_/g, " ");
    llmEl.className = `mind-state${llm.thinking ? " thinking" : ""}`;
    setText("rationale", llm.lastRationale, "No decisions yet.");
    const meta = [llm.model, llm.lastLatencyMs ? `${(llm.lastLatencyMs / 1000).toFixed(1)}s` : null, llm.lastFailure ? `last failure: ${llm.lastFailure.kind}` : null].filter(Boolean);
    $("llmMeta").textContent = meta.join(" · ");

    const dangerEl = $("danger");
    dangerEl.textContent = level === "none" ? "No threat data" : threat || "All clear";
    dangerEl.className = `danger-chip danger-${level}`;
    $("surroundingsCard").dataset.level = level;
    const dangerDetail = danger?.hostileCount ? `${danger.hostileCount} hostile${danger.hostileCount === 1 ? "" : "s"} tracked · danger ${Math.round(danger.score * 100)}%` : "";
    $("dangerDetail").textContent = dangerDetail;
    show("dangerDetail", Boolean(dangerDetail) && level !== "low");
    setText("uptime", duration(s.process?.uptimeSeconds));
  }

  // Each poll gets a deadline, and only the newest answer counts: a slow
  // response that lands after a newer one is dropped, never rendered.
  const STATE_DEADLINE_MS = 4000, STALE_AFTER_MS = 5000;
  let refreshSeq = 0, appliedSeq = 0, refreshing = false;
  async function refresh() {
    if (refreshing || document.hidden) return;
    refreshing = true;
    const requestStarted = Date.now();
    const seq = ++refreshSeq;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), STATE_DEADLINE_MS);
    try {
      const response = await fetch("/api/state", { cache: "no-store", signal: controller.signal });
      if (!response.ok) throw new Error(String(response.status));
      const state = await response.json();
      if (seq < appliedSeq) return;
      appliedSeq = seq;
      render(state, requestStarted);
    } catch {
      // A newer poll already answered; this one's failure says nothing new.
      if (seq < appliedSeq) return;
      markUnreachable();
    } finally {
      clearTimeout(timer); refreshing = false;
    }
  }
  function markUnreachable() {
    reachable = false; botLive = false;
    renderGear({});
    if (mode === false) renderGearDetail(null);
    viewerSession.update({ reachable: false, connected: false, running: false, session: lastState?.viewer?.session ?? "unknown" });
    publicAvailable = { questions: false, actions: false };
    publicWhy = { questions: "unreachable", actions: "unreachable" };
    updatePublicButtons();
    if (commandConnected && !commandBusy) commandStatus.textContent = "Connection lost. Tasks can't be sent until it's back.";
    commandConnected = false;
    updateCommandButtons();
    renderFreshness();
  }

  function toggleFullscreen() {
    const stage = $("stage");
    if (document.fullscreenElement) document.exitFullscreen?.();
    else stage.requestFullscreen?.();
  }
  // The viewer's recenter hotkey listens inside the iframe, so it only fired
  // after clicking the 3D view; forward R (and the button) into the frame.
  let viewerFrame = document.querySelector(".stage iframe");
  let rememberedMode = "3d", helpDismissed = false;
  try { rememberedMode = localStorage.getItem("cobblebob.mode") === "lightweight" ? "lightweight" : "3d"; helpDismissed = localStorage.getItem("cobblebob.help") !== "open"; } catch { helpDismissed = true; }
  const VIEWER_COPY = {
    loading: ["Loading viewer", "Checking Bob's status…"], connecting: ["Connecting to 3D", "Reserving a viewing seat…"],
    "loading-world": ["Loading the world", "Connected to 3D. Waiting for the first rendered scene…"],
    connected: ["Watching live", "The first scene is visible; nearby terrain may still be loading."], reconnecting: ["3D disconnected", "Retrying a few times with a short pause. Status and stories remain available."],
    capacity: ["All viewing seats are in use", "Stay for status and stories, or try lightweight. We will retry a few times with a short pause."],
    unavailable: ["3D temporarily unavailable", "You can retry 3D or use lightweight. The status feed has its own connection."],
    offline: ["Bob is offline", "Waiting for Bob to reconnect to Minecraft. Status and stories remain available."],
    "webgl-failed": ["3D graphics unavailable", "Your browser could not draw the world. Try reopening 3D or use lightweight."],
    paused: ["3D paused · seat released", "Status and stories are still available. Reopen 3D when you are ready."],
    background: ["3D seat released", "The tab was hidden for a minute. We will reconnect when you return."],
    lightweight: ["Lightweight view", "No 3D seat is in use. Status, stories and questions are available below."],
  };
  const viewerSession = new ViewerSession({
    mode: rememberedMode, origin: window.location.origin,
    token: frameToken, random: Math.random, schedule: (run, ms) => setTimeout(run, ms), cancel: timer => clearTimeout(timer),
    mount(token) {
      const replacement = viewerFrame.cloneNode(false);
      replacement.removeAttribute("src"); viewerFrame.replaceWith(replacement); viewerFrame = replacement;
      viewerFrame.addEventListener("load", sendView);
      viewerFrame.src = `/viewer/?visit=${token}`;
      return viewerFrame.contentWindow;
    },
    release() { viewerFrame.removeAttribute("src"); viewerFrame.src = "about:blank"; },
    changed(state) {
      const copy = VIEWER_COPY[state] || VIEWER_COPY.unavailable;
      setText("viewerHeading", copy[0]); setText("offlineReason", copy[1]);
      show("offline", state !== "connected"); setText("viewerStatus", state);
      document.body.classList.toggle("lightweight", viewerSession.mode === "lightweight" && mode === true);
      $("mode3d").setAttribute("aria-pressed", String(viewerSession.mode === "3d"));
      $("modeLight").setAttribute("aria-pressed", String(viewerSession.mode === "lightweight"));
      $("pause3d").disabled = viewerSession.mode !== "3d" || ["paused", "background", "offline"].includes(state);
      $("retry3d").disabled = ["connecting", "loading-world", "offline", "lightweight"].includes(state);
      $("retry3d").textContent = state === "paused" ? "Reopen 3D" : "Retry 3D";
      for (const id of ["findBob", "povToggle", "followToggle"]) $(id).disabled = state !== "connected";
    },
  });
  const chooseMode = value => { viewerSession.setMode(value); try { localStorage.setItem("cobblebob.mode", value); } catch {} };
  $("mode3d").addEventListener("click", () => chooseMode("3d"));
  $("modeLight").addEventListener("click", () => chooseMode("lightweight"));
  $("fallbackLight").addEventListener("click", () => chooseMode("lightweight"));
  $("pause3d").addEventListener("click", () => viewerSession.pause());
  $("retry3d").addEventListener("click", () => viewerSession.retry());
  const setHelp = dismissed => { helpDismissed = dismissed; $("firstHelp").hidden = dismissed; $("viewerHelp").setAttribute("aria-expanded", String(!dismissed)); try { localStorage.setItem("cobblebob.help", dismissed ? "dismissed" : "open"); } catch {} };
  $("dismissHelp").addEventListener("click", () => setHelp(true));
  $("viewerHelp").addEventListener("click", () => {
    if (helpDismissed) selectTab("live");
    setHelp(!helpDismissed);
    if (!helpDismissed) $("firstHelp").scrollIntoView({ block: "nearest" });
  });
  window.addEventListener("message", event => viewerSession.message(event.source, event.origin, event.data));
  window.addEventListener("pagehide", () => viewerSession.stop(), { once: true });
  document.addEventListener("visibilitychange", async () => {
    if (document.hidden) { viewerSession.visibility(false); stopMapPolling(); }
    else { await refresh(); viewerSession.visibility(true); if (panel.dataset.active === "map") startMapPolling(); }
  });
  // Camera modes (orbit, eyes, follow) live in the frame's camera; the shell
  // owns the mode and pushes it in, including after the frame reloads.
  const viewButtons = { eyes: $("povToggle"), follow: $("followToggle") };
  let view = "orbit";
  function sendView() {
    try {
      const win = viewerFrame.contentWindow;
      win.dispatchEvent(new win.CustomEvent("bob-cam", { detail: view }));
    } catch {}
  }
  function setView(mode) {
    view = mode;
    $("findBob").setAttribute("aria-pressed", String(mode === "orbit"));
    for (const [name, button] of Object.entries(viewButtons)) button.setAttribute("aria-pressed", String(name === mode));
    sendView();
  }
  const toggleView = (mode) => setView(view === mode ? "orbit" : mode);
  viewerFrame.addEventListener("load", sendView);
  function findBob() {
    if (view !== "orbit") { setView("orbit"); return; }
    try {
      const win = viewerFrame.contentWindow;
      win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "r" }));
    } catch {}
  }
  $("fullscreen").addEventListener("click", toggleFullscreen);
  $("findBob").addEventListener("click", findBob);
  $("povToggle").addEventListener("click", () => toggleView("eyes"));
  $("followToggle").addEventListener("click", () => toggleView("follow"));
  document.addEventListener("keydown", (event) => {
    if (event.target instanceof HTMLInputElement || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === "f" || event.key === "F") toggleFullscreen();
    else if (event.key === "r" || event.key === "R") findBob();
    else if (event.key === "v" || event.key === "V") toggleView("eyes");
    else if (event.key === "t" || event.key === "T") toggleView("follow");
    else if (event.key === "/" && !$("commandDock").hidden) { event.preventDefault(); $("commandInput").focus(); }
  });

  // Viewer Q&A (private page only): the server answers through the LLM.
  let commandConnected = null, commandBusy = false; // null until the first update, so the dock status always gets set
  const commandForm = $("commandForm"), commandInput = $("commandInput"), commandSend = $("commandSend"), commandStatus = $("commandStatus");
  // Stop lives in the dock and on the 3D stage, so it stays reachable from any tab and in fullscreen.
  const commandButtons = [...document.querySelectorAll("button[data-command]")];
  // Every owner control follows the same rule: live connection to Bob, or disabled.
  function updateCommandButtons() {
    commandSend.disabled = !commandConnected || commandBusy;
    $("commandPreview").disabled = !commandConnected || previewBusy;
    $("previewStart").disabled = !commandConnected || previewBusy;
    commandButtons.forEach((button) => { button.disabled = !commandConnected || (commandBusy && button.dataset.command !== "stop"); });
    updateChatButtons();
    document.querySelectorAll(".job-btn").forEach((button) => { button.disabled = !reachable; });
    document.querySelectorAll(".prep-btn").forEach((button) => { button.disabled = !commandConnected || commandBusy; });
  }
  function renderCommandReplies(entries) {
    const replies = entries.filter((entry) => entry.sender === "reply").slice(-4);
    const key = JSON.stringify(replies);
    const root = $("commandReplies");
    if (root.dataset.replies === key) return;
    root.dataset.replies = key;
    root.replaceChildren(...replies.map((entry) => el("p", "msg msg-bob", entry.message)));
  }
  async function sendCommand(command) {
    if (!command || !commandConnected || (commandBusy && command !== "stop")) return;
    commandBusy = true;
    updateCommandButtons();
    commandStatus.textContent = "Sending task…";
    try {
      const response = await fetch("/api/command", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ command }) });
      const body = await response.json().catch(() => ({}));
      commandStatus.textContent = response.ok ? body.answer : body.error || "Couldn't send this task.";
      if (response.ok && commandInput.value.trim() === command) commandInput.value = "";
    } catch {
      commandStatus.textContent = "Couldn't confirm delivery. Check Bob's task before retrying.";
    } finally {
      commandBusy = false;
      updateCommandButtons();
    }
  }
  commandForm.addEventListener("submit", (event) => { event.preventDefault(); void sendCommand(commandInput.value.trim()); });
  commandButtons.forEach((button) => button.addEventListener("click", () => { void sendCommand(button.dataset.command); }));
  // On narrow screens the dock is pinned to the viewport; reserve room for it.
  new ResizeObserver(([entry]) => { document.body.style.setProperty("--dock-h", `${Math.ceil(entry.borderBoxSize?.[0]?.blockSize ?? entry.target.offsetHeight)}px`); }).observe($("commandDock"));

  const chatLog = $("chatLog"), chatForm = $("chatForm"), chatInput = $("chatInput"), chatSend = $("chatSend");
  function addMessage(kind, value) {
    chatLog.querySelector(".chat-empty")?.remove();
    const row = document.createElement("p");
    row.className = `msg msg-${kind}`;
    row.textContent = value;
    chatLog.append(row);
    chatLog.scrollTop = chatLog.scrollHeight;
    return row;
  }
  let quickAsked = false;
  const quickButtons = [...document.querySelectorAll("#chatQuick button")];
  let chatBusy = false;
  function updateChatButtons() {
    const off = chatBusy || !commandConnected;
    chatSend.disabled = off;
    quickButtons.forEach((button) => { button.disabled = off; });
  }
  const setBusy = (busy) => { chatBusy = busy; updateChatButtons(); };
  quickButtons.forEach((button) => button.addEventListener("click", () => {
    if (chatSend.disabled) return;
    chatInput.value = button.textContent;
    quickAsked = true;
    chatForm.requestSubmit();
  }));
  chatForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const question = chatInput.value.trim();
    if (!question || chatSend.disabled) return;
    chatInput.value = "";
    setBusy(true);
    addMessage("you", question);
    const pending = addMessage("bob", "Thinking");
    pending.classList.add("msg-pending");
    try {
      const response = await fetch("/api/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question }) });
      const body = await response.json().catch(() => ({}));
      if (response.ok && body.answer) { pending.textContent = body.answer; pending.classList.remove("msg-pending"); }
      else { pending.remove(); addMessage("error", body.error || "CobbleBob couldn't answer right now."); }
    } catch {
      pending.remove(); addMessage("error", "Couldn't reach CobbleBob.");
    } finally {
      setBusy(false);
      // Refocusing after a chip tap would pop the keyboard on phones.
      if (!quickAsked) chatInput.focus();
      quickAsked = false;
    }
  });

  let publicAvailable = { questions: false, actions: false }, publicBusy = false;
  // Why each feature is off, and until when it is cooling down: shared (from state) or this visitor's own (from a refusal).
  let publicWhy = { questions: "offline", actions: "offline" };
  let sharedUntil = { questions: 0, actions: 0 }, ownUntil = { questions: 0, actions: 0 };
  let helloUntil = 0, helloSharedUntil = 0, allowedActions = null;
  let publicActivity = "offline";
  const publicButtons = [...document.querySelectorAll("#publicActions button")];
  const ACTIVITY = {
    offline: { label: "Offline", doing: "offline" },
    recovering: { label: "Recovering", doing: "recovering" },
    building: { label: "Building", doing: "building" },
    gathering: { label: "Gathering", doing: "gathering" },
    exploring: { label: "Exploring", doing: "exploring" },
    resting: { label: "Resting", doing: "resting" },
    working: { label: "Working", doing: "doing chores" },
  };
  function renderPublicStatus(status, connected) {
    const activity = connected && ACTIVITY[status?.activity] ? status.activity : "offline";
    publicActivity = activity;
    const { label } = ACTIVITY[activity];
    $("statusCard").dataset.activity = activity;
    $("statusChip").dataset.activity = activity;
    setText("statusLabel", label);
    setText("statusChipLabel", label);
    setText("statusDetail", connected ? status?.detail : "CobbleBob isn't connected to the world right now.");
    const started = connected && status?.since ? Date.parse(status.since) : NaN;
    const sinceText = Number.isFinite(started) && Date.now() - started >= 5000 ? `For ${span(Date.now() - started)}` : null;
    setText("statusSince", sinceText); show("statusSince", Boolean(sinceText));
  }
  /** One plain sentence for why *feature* can't be used right now, or null when it can. */
  function publicNote(feature) {
    const why = publicWhy[feature];
    const asking = feature === "questions";
    if (why === "unreachable") return "Can't reach the page's server. Retrying…";
    if (why === "offline") return asking ? "Bob is offline, so he can't answer right now." : "Bob is offline, so he can't act right now.";
    if (why === "disabled") return asking ? "Questions are switched off right now." : "Actions are switched off right now.";
    if (why === "busy") {
      if (asking) return "Bob is answering another viewer. Try again in a moment.";
      if (publicActivity === "resting") return "Bob isn't free right now: he's thinking or keeping an eye out. Actions open when he's idle and safe.";
      return `Bob is busy ${ACTIVITY[publicActivity]?.doing ?? "working"}. Actions open when he's idle and safe.`;
    }
    const left = Math.max(ownUntil[feature], sharedUntil[feature]) - Date.now();
    if (left > 0) return ownUntil[feature] >= sharedUntil[feature]
      ? `You can ${asking ? "ask" : "try"} again in ${span(left)}.`
      : `Shared cooldown: ready in ${span(left)}.`;
    return null;
  }
  function updatePublicButtons() {
    const notes = { questions: publicNote("questions"), actions: publicNote("actions") };
    if (notes.actions === null && publicAvailable.actions && allowedActions !== null && allowedActions.length > 0 && allowedActions.length < publicButtons.length)
      notes.actions = "Turning isn't available right now. Hello and wave are.";
    const cooling = (feature) => Math.max(ownUntil[feature], sharedUntil[feature]) > Date.now();
    $("publicAsk").disabled = publicBusy || !publicAvailable.questions || ["busy", "disabled", "offline", "unreachable"].includes(publicWhy.questions) || cooling("questions");
    document.querySelectorAll("#publicSuggestions button").forEach(button => { button.disabled = $("publicAsk").disabled; });
    publicButtons.forEach(button => { button.disabled = publicBusy || !publicAvailable.actions || cooling("actions") || (allowedActions !== null && !allowedActions.includes(button.dataset.action)) || button.dataset.action === "hello" && Math.max(helloUntil, helloSharedUntil) > Date.now(); if (button.dataset.action === "hello") button.textContent = Math.max(helloUntil, helloSharedUntil) > Date.now() ? `Hello (${span(Math.max(helloUntil, helloSharedUntil) - Date.now())})` : "Say hello"; });
    // Only explain once the page knows it is public; the private shell never shows these.
    for (const [feature, id] of [["questions", "questionNote"], ["actions", "actionNote"]]) {
      const note = mode === true ? publicBusy ? "A public request is pending. Please wait for the result." : notes[feature] : null;
      setText(id, note); show(id, Boolean(note));
      $(id).dataset.why = note ? publicWhy[feature] ?? "cooldown" : "";
    }
  }
  async function publicSubmit(feature, body) {
    const key = feature === "question" ? "questions" : "actions";
    if (publicBusy || !publicAvailable[key] || Math.max(ownUntil[key], sharedUntil[key]) > Date.now()) return;
    if (feature === "question" && (!body.question.trim() || [...body.question].length > 200)) return;
    const requestStarted = Date.now();
    publicBusy = true; updatePublicButtons();
    // Model answers may take the server's full 45 s (plus up to 5 s reading the
    // body); actions settle within its 8 s deadline. Wait a little past each.
    const asking = feature === "question";
    $("publicReply").textContent = asking ? "Bob is thinking…" : "Sending…";
    // Actions: "sent" is a local dispatch, not a Minecraft confirmation; the server's text says which.
    $("publicReply").dataset.delivery = asking ? "" : "pending";
    $("publicReply").classList.toggle("thinking", asking);
    let historyRow;
    if (asking) {
      historyRow = el("li", "public-turn");
      historyRow.append(el("p", "question-text", body.question), el("p", "answer-text", "Waiting for Bob…"));
      $("publicHistory").append(historyRow);
      while ($("publicHistory").children.length > 8) $("publicHistory").firstElementChild.remove();
    }
    const settle = message => { $("publicReply").textContent = message; if (historyRow) historyRow.lastElementChild.textContent = message; };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), asking ? 52_000 : 9_500);
    try {
      const response = await fetch(`/api/public/${feature}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: controller.signal });
      const result = await response.json();
      if (typeof result.retryAfterMs === "number") {
        const until = retryUntil(requestStarted, Date.now(), result.retryAfterMs);
        ownUntil[key] = Math.max(ownUntil[key], until);
      }
      if (typeof result.helloRetryAfterMs === "number") helloUntil = retryUntil(requestStarted, Date.now(), result.helloRetryAfterMs);
      const label = result.answerKind === "rules" ? "Basic status: Bob can't answer freely right now. " : result.answerKind === "refusal" ? "Bob declined this question. " : "";
      settle(label + (result.text || "Public interaction unavailable."));
      if (!asking) $("publicReply").dataset.delivery = ["sent", "not_sent", "uncertain"].includes(result.delivery) ? result.delivery : "uncertain";
      if (asking && response.ok && result.code === "ok" && result.answerKind !== "refusal" && $("publicQuestion").value === body.question) $("publicQuestion").value = "";
    } catch {
      // Lost response: never retried automatically; the visitor only learns it is unconfirmed.
      if (!asking) $("publicReply").dataset.delivery = "uncertain";
      settle(feature === "action" ? "Delivery could not be confirmed." : controller.signal.aborted ? "Bob took too long to answer. Try again later." : "Couldn't reach Bob. Try again later."); }
    finally { clearTimeout(timer); $("publicReply").classList.remove("thinking"); publicBusy = false; updatePublicButtons(); }
  }
  $("publicQuestionForm").addEventListener("submit", event => { event.preventDefault(); void publicSubmit("question", { question: $("publicQuestion").value }); });
  document.querySelectorAll("#publicSuggestions button").forEach(button => button.addEventListener("click", () => {
    if ($("publicQuestion").value.trim()) { $("publicReply").textContent = "Your draft is still in the question box. Send or clear it before choosing a suggestion."; return; }
    $("publicQuestion").value = button.textContent;
    void publicSubmit("question", { question: button.textContent });
  }));
  $("clearPublicHistory").addEventListener("click", () => $("publicHistory").replaceChildren());
  publicButtons.forEach(button => button.addEventListener("click", () => { if (button.dataset.action === "hello" && Math.max(helloUntil, helloSharedUntil) > Date.now()) return; void publicSubmit("action", { action: button.dataset.action }); }));

  // ---- Shared helpers for the owner-only panels ----
  let lastState = null;
  const since = (iso) => {
    if (!iso) return "";
    const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
    return s < 45 ? "just now" : `${ago(iso)} ago`;
  };
  const span = (ms) => {
    const s = Math.max(0, Math.round(ms / 1000));
    return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${Math.floor(s / 3600)}h ${Math.round((s % 3600) / 60)}m`;
  };
  const words = (value) => String(value ?? "").replace(/^minecraft:/, "").replace(/_/g, " ");
  const roman = (n) => ["", "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X"][n] || String(n);
  async function postJson(path, body) {
    const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const data = await response.json().catch(() => ({}));
    return { ok: response.ok, data };
  }
  function keyed(root, key, build) {
    if (root.dataset.key === key) return;
    root.dataset.key = key;
    build();
  }

  // ---- Jobs: one work trail per request (command -> goal -> build -> step -> blocker -> next steps) ----
  const KIND_LABEL = { command: "You asked", goal: "Goal", build: "Build", task: "Step", blocker: "Blocked", step: "Next" };
  const CONFIRM = new Set(["cancel", "change_plan", "set_aside"]);
  let trailFilter = "all", jobBusy = false, focusRef = null;
  document.querySelectorAll("[data-filter]").forEach((button) => button.addEventListener("click", () => {
    trailFilter = button.dataset.filter;
    document.querySelectorAll("[data-filter]").forEach((other) => other.setAttribute("aria-pressed", String(other === button)));
    $("jobTrails").dataset.key = "";
    renderJobs(lastState?.jobs);
  }));
  async function jobAction(target) {
    if (jobBusy) return;
    jobBusy = true;
    $("jobStatus").textContent = "Sending…";
    try {
      const { ok, data } = await postJson("/api/job", { kind: target.kind, id: target.id, action: target.action });
      $("jobStatus").textContent = ok ? data.answer : data.error || "That didn't work.";
    } catch {
      $("jobStatus").textContent = "Couldn't reach CobbleBob.";
    } finally {
      jobBusy = false;
      void refresh();
    }
  }
  // Cancelling or dropping a plan cannot be undone: the first press arms it,
  // the second acts. Armed state is kept by job and action, not by button, so
  // a live update that redraws the row keeps "Confirm" until it times out.
  const ARM_MS = 4000;
  const armed = new Map();
  const targetKey = (target) => `${target.kind}:${target.id}:${target.action}`;
  const isArmed = (target) => (armed.get(targetKey(target)) ?? 0) > Date.now();
  function paintAction(button, target) {
    button.className = `job-btn ${target.tone}`;
    const label = isArmed(target) ? `Confirm: ${target.label.toLowerCase()}` : target.label;
    if (button.textContent !== label) button.textContent = label;
    button.dataset.armed = isArmed(target) ? "1" : "";
    button.disabled = !reachable;
  }
  function actionButton(target) {
    const button = el("button");
    button.type = "button";
    button.dataset.key = targetKey(target);
    button.jobTarget = target;
    paintAction(button, target);
    button.addEventListener("click", () => {
      const current = button.jobTarget;
      if (CONFIRM.has(current.action) && !isArmed(current)) {
        const key = targetKey(current);
        armed.set(key, Date.now() + ARM_MS);
        paintAction(button, current);
        setTimeout(() => {
          if ((armed.get(key) ?? 0) > Date.now()) return;
          armed.delete(key);
          document.querySelectorAll(".job-btn").forEach((other) => { if (other.dataset.key === key && other.jobTarget) paintAction(other, other.jobTarget); });
        }, ARM_MS + 50);
        return;
      }
      armed.delete(targetKey(current));
      void jobAction(current);
    });
    return button;
  }
  /**
   * Make *parent*'s children match *items*, keyed by `data-key`: existing
   * elements are updated in place (so focus and hover survive), new ones are
   * built, and missing ones removed. Elements only move when out of order.
   */
  function reconcile(parent, items, keyOf, make, update) {
    const existing = new Map();
    for (const child of [...parent.children]) {
      if (child.dataset.key !== undefined && !existing.has(child.dataset.key)) existing.set(child.dataset.key, child);
      else child.remove();
    }
    const next = items.map((item) => {
      const key = keyOf(item);
      const old = existing.get(key);
      existing.delete(key);
      if (old) { update(old, item); return old; }
      const fresh = make(item);
      fresh.dataset.key = key;
      return fresh;
    });
    for (const stale of existing.values()) stale.remove();
    next.forEach((node, i) => { if (parent.children[i] !== node) parent.insertBefore(node, parent.children[i] ?? null); });
  }
  const slug = (value) => String(value).replace(/[^a-z_]/gi, "_");
  /** One job node, built once with every slot and then kept current by fillNode. */
  function trailNode(node) {
    const row = el("li");
    row.dataset.ref = node.ref;
    const head = el("div", "job-head");
    const title = el("span", "tnode-title");
    title.append(el("span", "tkind"), el("span", "job-title"));
    head.append(title, el("em"));
    const bar = el("div", "mini");
    bar.append(el("i"));
    row.append(head, bar, el("p", "sub"), el("p", "job-detail"), el("div", "job-actions"), el("ul", "tchildren"));
    fillNode(row, node);
    return row;
  }
  function fillNode(row, node) {
    const [head, bar, sub, detail, actions, children] = row.children;
    const set = (target, value) => { if (target.textContent !== value) target.textContent = value; };
    const cls = `tnode tnode-${node.kind} st-${slug(node.status)}${row.classList.contains("focus") ? " focus" : ""}`;
    if (row.className !== cls) row.className = cls;
    const [kind, title] = head.firstChild.children;
    set(kind, KIND_LABEL[node.kind] || node.kind);
    set(title, node.title);
    const badgeEl = head.lastChild;
    badgeEl.className = `badge ${slug(node.status)}`;
    set(badgeEl, words(node.status));
    const meta = [...node.meta];
    bar.hidden = !node.progress;
    if (node.progress) {
      const pct = node.progress.total ? Math.round((node.progress.done / node.progress.total) * 100) : 0;
      bar.firstChild.style.width = `${pct}%`;
      meta.push(`${node.progress.done}/${node.progress.total} blocks`);
    }
    set(sub, meta.join(" · ")); sub.hidden = meta.length === 0;
    set(detail, node.detail || ""); detail.hidden = !node.detail;
    actions.hidden = node.actions.length === 0;
    reconcile(actions, node.actions, targetKey, actionButton, (button, target) => { button.jobTarget = target; paintAction(button, target); });
    children.hidden = node.children.length === 0;
    reconcile(children, node.children, (child) => child.ref, trailNode, fillNode);
  }
  function trailRow(trail) {
    const row = el("li");
    row.append(el("ul", "tchildren root"));
    fillTrail(row, trail);
    return row;
  }
  function fillTrail(row, trail) {
    const cls = `trail trail-${slug(trail.status)}${trail.owner ? " owner" : ""}`;
    if (row.className !== cls) row.className = cls;
    row.dataset.ref = trail.ref;
    reconcile(row.firstChild, [trail.root], (node) => node.ref, trailNode, fillNode);
  }
  /** Keep a trail list current without rebuilding rows, so buttons keep focus and confirm state. */
  function renderTrailList(root, trails, empty) {
    if (!trails.length) {
      const only = root.children.length === 1 && root.firstChild.classList.contains("empty-row") ? root.firstChild : null;
      if (only) only.textContent = empty; else root.replaceChildren(el("li", "sub empty-row", empty));
      return;
    }
    reconcile(root, trails, (trail) => trail.ref, trailRow, fillTrail);
  }
  const matchesFilter = (trail) => trailFilter === "all" || trail.status === trailFilter;
  function* walk(node) { yield node; for (const child of node.children) yield* walk(child); }
  function findTrail(ref) {
    for (const trail of lastState?.jobs?.trails || []) for (const node of walk(trail.root)) if (node.ref === ref) return { trail, node };
    return null;
  }
  /** The ref to open for a problem on something: its own blocker when it has one. */
  function problemRef(ref) {
    const found = findTrail(ref);
    if (!found) return ref;
    for (const node of walk(found.node)) if (node.kind === "blocker") return node.ref;
    return ref;
  }
  /** Open the Jobs tab on one exact node and its next steps. */
  function openRef(ref) {
    focusRef = ref;
    selectTab("jobs");
    const found = findTrail(ref);
    // A filter that hides the target gives way to "All".
    if (found && !found.trail.finished && !matchesFilter(found.trail)) document.querySelector('[data-filter="all"]').click();
    $("jobTrails").dataset.key = "";
    $("jobFinished").dataset.key = "";
    renderJobs(lastState?.jobs);
  }
  function applyFocus() {
    if (focusRef === null) return;
    const ref = focusRef;
    focusRef = null;
    const target = [...document.querySelectorAll("#jobTrails [data-ref], #jobFinished [data-ref]")].find((node) => node.dataset.ref === ref);
    if (!target) { $("jobStatus").textContent = "That has already cleared."; return; }
    const details = target.closest("details");
    if (details) details.open = true;
    target.classList.add("focus");
    target.scrollIntoView({ block: "center", behavior: "smooth" });
    setTimeout(() => target.classList.remove("focus"), 4000);
  }
  function renderJobs(jobs) {
    if (!jobs) return;
    const minute = Math.floor(Date.now() / 60000);
    const trails = jobs.trails || [];
    const live = trails.filter((trail) => !trail.finished);
    const finished = trails.filter((trail) => trail.finished);
    const shown = live.filter(matchesFilter);
    keyed($("jobTrails"), JSON.stringify([shown, trailFilter, minute]), () => renderTrailList($("jobTrails"), shown, trailFilter === "all" ? "Nothing to do right now." : `Nothing ${trailFilter}.`));
    $("jobTrailCount").textContent = live.length ? String(live.length) : "";
    show("jobFinishedWrap", finished.length > 0);
    $("jobFinishedCount").textContent = finished.length ? String(finished.length) : "";
    keyed($("jobFinished"), JSON.stringify([finished, minute]), () => renderTrailList($("jobFinished"), finished, ""));
    renderLatestCommand((jobs.commands || [])[0]);
    const trouble = live.some((trail) => trail.status === "blocked" || trail.status === "failed");
    if (panel.dataset.active !== "jobs") $("jobsAlert").hidden = !trouble;
    applyFocus();
  }
  /** A problem shown anywhere that opens its exact job (and next steps) in Jobs. */
  function problemLink(label, ref, tag = "span") {
    const button = el("button", "problem-link");
    button.type = "button";
    button.title = "Open in Jobs";
    button.append(el(tag, "", label), el("span", "problem-go", "Open in Jobs ›"));
    button.addEventListener("click", () => openRef(problemRef(ref)));
    return button;
  }
  function list(root, items, empty, build) {
    root.replaceChildren(...(items.length ? items.map(build) : [el("li", "sub", empty)]));
  }
  const COMMAND_LABEL = { waiting: "waiting", answered: "answered", queued: "queued", running: "running", paused: "paused", blocked: "blocked", done: "done", failed: "failed", cancelled: "cancelled" };
  function renderLatestCommand(command) {
    const root = $("commandLatest");
    root.hidden = !command;
    if (!command) return;
    keyed(root, JSON.stringify([command.id, command.status, command.steps.length]), () => {
      const line = el("p", "sub");
      line.append(el("span", "", `Last task “${command.text.length > 40 ? `${command.text.slice(0, 39)}…` : command.text}”`), el("em", `badge ${command.status}`, COMMAND_LABEL[command.status] || command.status));
      const open = el("button", "link-btn", command.status === "blocked" ? "See blocker" : "Track in Jobs");
      open.type = "button";
      open.addEventListener("click", () => openRef(problemRef(`command:${command.id}`)));
      root.replaceChildren(line, open);
    });
  }

  // ---- Gear condition and supply readiness ----
  function conditionNode(item) {
    const node = el("div", "cond");
    if (item?.durability) {
      const pct = item.durability.percent;
      const bar = el("div", `mini dura ${pct < 25 ? "low" : pct < 50 ? "mid" : ""}`);
      const fill = el("i");
      fill.style.width = `${pct}%`;
      bar.append(fill);
      node.append(bar, el("small", "", `${pct}% · ${item.durability.remaining}/${item.durability.max} uses`));
    }
    if (item?.enchantments?.length) node.append(el("small", "enchants", item.enchantments.map((e) => `${words(e.name)} ${roman(e.level)}`).join(", ")));
    return node;
  }
  function renderGearDetail(gear) {
    lastGearDetail = gear;
    for (const [slot, row] of equipmentRows) {
      let cond = row.querySelector(".cond");
      const item = gear?.equipment?.[slot];
      const next = conditionNode(item);
      if (cond && cond.innerHTML === next.innerHTML) continue;
      if (cond) cond.replaceWith(next); else row.append(next);
    }
    $("slotSummary").textContent = gear ? `${gear.slots.free} of ${gear.slots.total} slots free.` : "";
    if (!gear) {
      const why = reachable ? "while CobbleBob is offline" : "until the connection is back";
      keyed($("readiness"), `none:${why}`, () => list($("readiness"), [], `Gear data unavailable ${why}.`, () => null));
      keyed($("toolCondition"), `none:${why}`, () => list($("toolCondition"), [], `Tool condition unavailable ${why}.`, () => null));
      keyed($("supplies"), `none:${why}`, () => { const row = el("tr"); const cell = el("td", "sub", `Supplies unavailable ${why}.`); cell.colSpan = 4; row.append(cell); $("supplies").replaceChildren(row); });
      $("readyCount").textContent = "—";
      $("readyCount").className = "count";
      $("readyHeadline").hidden = $("readyActions").hidden = true;
      $("readyTitle").textContent = "Ready to head out?";
      return;
    }
    // Judged for the job Bob is on or about to start; the general checklist only when no job is known.
    const job = gear.jobReadiness || null;
    const checks = job ? job.checks : gear.readiness;
    const ready = checks.filter((check) => check.ok).length;
    const status = job ? job.status : ready === checks.length ? "ready" : ready === 0 ? "not-ready" : "partial";
    $("readyTitle").textContent = job ? (job.subject ? `Ready for ${job.subject.charAt(0).toLowerCase()}${job.subject.slice(1)}?` : "Ready for the next job?") : "Ready to head out?";
    $("readyCount").textContent = `${ready}/${checks.length} ready`;
    $("readyCount").className = `count ready-${status}`;
    $("readyHeadline").hidden = !job;
    if (job) {
      $("readyHeadline").className = `ready-headline ready-${status}`;
      $("readyHeadline").textContent = `${status === "ready" ? "✓" : status === "partial" ? "◐" : "✗"} ${job.headline}`;
    }
    $("readyActions").hidden = !job || job.actions.length === 0;
    keyed($("readyActions"), JSON.stringify(job ? job.actions : []), () => $("readyActions").replaceChildren(...(job ? job.actions : []).map((action) => {
      const button = el("button", "prep-btn", action.label);
      button.type = "button";
      button.title = `Ask Bob: “${action.command}”`;
      button.disabled = !commandConnected || commandBusy;
      button.addEventListener("click", () => { void sendCommand(action.command); });
      return button;
    })));
    keyed($("readiness"), JSON.stringify(checks), () => list($("readiness"), checks, "", (check) => {
      const row = el("li", check.ok ? "ok" : "bad");
      row.append(el("span", "tick", check.ok ? "✓" : "✗"), el("span", "", check.label), el("b", "mono", check.detail));
      return row;
    }));
    keyed($("supplies"), JSON.stringify(gear.supplies), () => $("supplies").replaceChildren(...gear.supplies.map((supply) => {
      const row = el("tr");
      // Unopened chests are Unknown, never zero; a shortfall is only claimed when it's certain.
      const known = supply.stored !== null;
      const short = supply.target !== null && known && supply.carried + supply.stored < supply.target;
      row.append(el("td", "", supply.label), el("td", "mono", String(supply.carried)), el("td", known ? "mono" : "unknown", known ? String(supply.stored) : "Unknown"), el("td", `mono${short ? " short" : ""}`, supply.target === null ? "—" : String(supply.target)));
      return row;
    })));
    $("suppliesSeen").textContent = gear.storageSeenAt ? `Carried versus stored in the home chests (chests last checked ${since(gear.storageSeenAt)}).` : "Carried versus stored. The home chests haven't been opened yet, so stored counts are unknown.";
    keyed($("toolCondition"), JSON.stringify([itemTextures.size, gear.tools]), () => list($("toolCondition"), gear.tools, "No spare tools or armor carried.", (item) => {
      const row = el("li");
      const label = el("span", "inventory-item");
      label.append(itemIcon(item.name), el("span", "item-label", `${itemName(item.name)}${item.count > 1 ? ` ×${item.count}` : ""}`));
      row.append(label, conditionNode(item));
      return row;
    }));
  }

  // ---- Build preview: compile a build without starting it ----
  // While a preview is open it is re-planned every few seconds against what
  // the viewer saw; any difference marks it outdated (nothing is swapped in
  // until the owner updates it), and Start re-checks placement on the server.
  let previewBusy = false, preview = null, ghostVisible = true, freshPreview = null, staleReasons = [], checkTimer = null, checking = false;
  const PREVIEW_CHECK_MS = 6000;
  const ANCHORS = { home: ["Home plot", false], current: ["Where Bob stands · moves with him", true], owner: ["Beside you · moves with you", true] };
  function sendGhost() {
    try {
      const win = viewerFrame.contentWindow;
      const detail = preview && ghostVisible ? { palette: preview.ghost.palette, blocks: preview.ghost.blocks, footprint: preview.footprint, facing: preview.facing } : null;
      win.dispatchEvent(new win.CustomEvent("bob-preview", { detail }));
    } catch {}
  }
  function frameBuild() {
    if (!preview) return;
    setView("orbit");
    try {
      const win = viewerFrame.contentWindow;
      win.dispatchEvent(new win.CustomEvent("bob-frame", { detail: { footprint: preview.footprint, facing: preview.facing } }));
    } catch {}
  }
  viewerFrame.addEventListener("load", () => { if (preview) setTimeout(sendGhost, 1500); });
  const baseline = (p) => ({ origin: p.origin, structureType: p.structureType, designHash: p.designHash, resumes: p.resumes, site: p.site, materials: p.materials.map((m) => ({ material: m.material, missing: m.missing })) });
  function clearPreview() {
    preview = null; freshPreview = null; staleReasons = [];
    stopPreviewChecks();
    $("previewCard").hidden = true;
    $("stageFrame").hidden = true;
    sendGhost();
  }
  function renderPreviewState() {
    const stale = staleReasons.length > 0;
    $("previewCard").classList.toggle("stale", stale);
    const state = $("previewState");
    state.textContent = stale ? "Outdated" : checking ? "Checking…" : "Current";
    state.className = `preview-state${stale ? " stale" : checking ? " checking" : ""}`;
    $("previewStale").hidden = !stale;
    $("previewStaleTitle").textContent = freshPreview ? "Outdated: conditions changed since this preview" : "Outdated: this preview can't be checked right now";
    $("previewStaleList").replaceChildren(...staleReasons.map((reason) => el("li", "", reason)));
    $("previewRefresh").hidden = freshPreview === null;
    if (preview) $("previewChecked").textContent = `· planned ${since(preview.generatedAt)}`;
  }
  function showPreview(next, { reveal = false } = {}) {
    preview = next;
    freshPreview = null; staleReasons = [];
    ghostVisible = true;
    $("previewLook").textContent = "Hide ghost";
    $("previewCommand").textContent = next.command;
    const [anchorText, moving] = ANCHORS[next.anchor] ?? ANCHORS.owner;
    $("previewAnchor").textContent = anchorText;
    $("previewAnchor").className = `anchor-chip${moving ? " moving" : ""}`;
    $("previewName").textContent = `${next.name}${next.resumes ? " (resumes)" : ""}`;
    const f = next.footprint;
    $("previewFootprint").textContent = `${f.width} × ${f.depth}, ${f.height} tall`;
    $("previewFacing").textContent = next.facing ? next.facing : "no door";
    $("previewBlocks").textContent = `${next.blocks}${next.site.placed ? ` (${next.site.placed} done)` : ""}`;
    const bob = lastState?.self?.position;
    const distance = bob ? Math.round(Math.hypot((f.minX + f.maxX) / 2 - bob.x, (f.minZ + f.maxZ) / 2 - bob.z)) : null;
    $("previewSite").textContent = `${f.minX}, ${f.minY}, ${f.minZ}${distance !== null ? ` · ${distance} m away` : ""}`;
    // Problems first: site conflicts, then shortages, biggest first.
    const short = next.materials.filter((m) => m.missing > 0).sort((a, b) => b.missing - a.missing);
    const problems = [];
    if (next.site.obstructed) problems.push(["", `${next.site.obstructed} planned ${next.site.obstructed === 1 ? "cell holds" : "cells hold"} other blocks that need clearing first.`]);
    if (next.site.unloaded) problems.push(["mid", `${next.site.unloaded} ${next.site.unloaded === 1 ? "cell is" : "cells are"} in unloaded chunks and weren't checked.`]);
    if (next.resumes) problems.push(["mid", "An unfinished build already sits here; starting resumes it."]);
    for (const m of short) problems.push(["mid", `Short ${m.missing} ${words(m.material)} (need ${m.needed}, ${m.stored === null ? `carrying ${m.carried}; stored unknown` : `have ${m.carried + m.stored}`}).`]);
    $("previewProblems").replaceChildren(...problems.map(([kind, text]) => el("li", kind, text)));
    $("previewReady").hidden = problems.length > 0;
    const rows = [...short, ...next.materials.filter((m) => m.missing === 0)];
    $("previewMaterials").replaceChildren(...rows.map((m) => {
      const row = el("tr", m.missing ? "short-row" : "");
      row.append(el("td", "", words(m.material)), el("td", "mono", String(m.needed)), el("td", "mono", String(m.carried)), m.stored === null ? el("td", "unknown", "Unknown") : el("td", "mono", String(m.stored)), el("td", `mono${m.missing ? " short" : " ok"}`, m.missing ? String(m.missing) : "✓"));
      return row;
    }));
    // Site conflicts and the resume note are already listed above.
    const notes = next.notes.filter((note) => !/would need clearing|haven't loaded|already sits here/.test(note));
    if (next.ghost.truncated) notes.push("The ghost shows the first part of a very large build.");
    $("previewNotes").replaceChildren(...notes.map((note) => el("li", "", note)));
    $("previewCard").hidden = false;
    $("stageFrame").hidden = false;
    renderPreviewState();
    sendGhost();
    startPreviewChecks();
    if (reveal) {
      selectTab("live");
      const card = $("previewCard");
      const smooth = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      requestAnimationFrame(() => { card.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" }); card.focus({ preventScroll: true }); });
    }
  }
  function markStale(reasons, fresh) {
    staleReasons = reasons;
    freshPreview = fresh;
    renderPreviewState();
  }
  async function checkPreview() {
    if (!preview || checking || previewBusy || document.hidden) return;
    const watched = preview;
    checking = true;
    renderPreviewState();
    try {
      const { ok, data } = await postJson("/api/preview", { command: watched.command, baseline: baseline(watched) });
      if (preview !== watched) return;
      if (ok && data.preview) {
        const changes = [...(data.changes?.placement ?? []), ...(data.changes?.conditions ?? [])];
        markStale(changes, changes.length ? data.preview : null);
      } else markStale([data.error || "CobbleBob couldn't re-plan this build."], null);
    } catch {
      if (preview === watched) markStale(["CobbleBob can't be reached to re-check this preview."], null);
    } finally {
      checking = false;
      if (preview === watched) renderPreviewState();
    }
  }
  function startPreviewChecks() {
    if (checkTimer === null) checkTimer = setInterval(() => { void checkPreview(); }, PREVIEW_CHECK_MS);
  }
  function stopPreviewChecks() {
    if (checkTimer !== null) clearInterval(checkTimer);
    checkTimer = null;
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden && preview) void checkPreview(); });
  async function previewBuild() {
    const command = commandInput.value.trim();
    if (!command) { commandStatus.textContent = "Type a build request first, like “build a tower at home”."; return; }
    previewBusy = true;
    updateCommandButtons();
    commandStatus.textContent = "Planning the build…";
    try {
      const { ok, data } = await postJson("/api/preview", { command });
      if (ok && data.preview) { showPreview(data.preview, { reveal: true }); commandStatus.textContent = "Preview ready. Nothing has started yet."; }
      else commandStatus.textContent = data.error || "Couldn't preview that build.";
    } catch {
      commandStatus.textContent = "Couldn't reach CobbleBob for a preview.";
    } finally {
      previewBusy = false;
      updateCommandButtons();
    }
  }
  async function startPreviewed() {
    if (!preview || previewBusy) return;
    const started = preview;
    previewBusy = true;
    updateCommandButtons();
    $("previewStart").disabled = true;
    commandStatus.textContent = "Checking the site before starting…";
    try {
      const { ok, data } = await postJson("/api/preview/start", { command: started.command, baseline: baseline(started) });
      if (preview !== started) return;
      if (ok) { clearPreview(); commandStatus.textContent = data.answer || "Sent to CobbleBob."; return; }
      commandStatus.textContent = data.error || "Couldn't start this build.";
      if (data.preview) markStale([...(data.changes?.placement ?? []), ...(data.changes?.conditions ?? [])], data.preview);
      else markStale([data.error || "Couldn't start this build."], null);
    } catch {
      commandStatus.textContent = "Couldn't confirm the start. Check Bob's task before retrying.";
    } finally {
      previewBusy = false;
      updateCommandButtons();
    }
  }
  $("commandPreview").addEventListener("click", () => { void previewBuild(); });
  $("previewClear").addEventListener("click", clearPreview);
  $("previewRefresh").addEventListener("click", () => {
    if (!freshPreview) return;
    showPreview(freshPreview);
    commandStatus.textContent = "Preview updated. Nothing has started yet.";
  });
  $("previewFrame").addEventListener("click", frameBuild);
  $("stageFrame").addEventListener("click", frameBuild);
  $("previewLook").addEventListener("click", () => {
    ghostVisible = !ghostVisible;
    $("previewLook").textContent = ghostVisible ? "Hide ghost" : "Show ghost";
    sendGhost();
  });
  $("previewStart").addEventListener("click", () => { void startPreviewed(); });

  // ---- Map: remembered places, Bob, his destination and route ----
  const map = { data: null, cx: 0, cz: 0, scale: 3, follow: true, timer: null, drag: null, picked: null, note: null, layers: { trail: true, path: true, resources: true, chests: true, deaths: true, locations: true } };
  const canvas = $("mapCanvas");
  const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  async function loadMap() {
    try {
      const response = await fetch("/api/map", { cache: "no-store" });
      if (!response.ok) throw new Error(String(response.status));
      map.data = await response.json();
      if (map.follow && map.data.bob) { map.cx = map.data.bob.x; map.cz = map.data.bob.z; }
      // Keep the open detail card on the same marker, with fresh distances.
      if (map.picked) map.picked = markers().find((m) => sameMarker(m, map.picked)) ?? null;
      drawMap();
      renderMapFacts();
      renderDetail();
    } catch {
      $("mapInfo").textContent = "The map is unavailable right now.";
    }
  }
  function startMapPolling() {
    if (map.timer !== null || mode !== false) return;
    void loadMap();
    map.timer = setInterval(loadMap, 2000);
  }
  function stopMapPolling() {
    if (map.timer !== null) clearInterval(map.timer);
    map.timer = null;
  }
  const resourceColor = (name) => /ore|iron|coal|gold|copper|diamond|redstone|lapis|emerald|quartz/.test(name) ? "#f2b84b"
    : /log|wood|leaves|sapling/.test(name) ? "#3ccf7e" : /stone|cobble|deepslate|granite|diorite|andesite|tuff/.test(name) ? "#b8c4cc"
    : /wheat|carrot|potato|beet|melon|pumpkin|sugar|berry/.test(name) ? "#f58fb0" : "#2ee6f0";
  function project(x, z, w, h) { return [(x - map.cx) * map.scale + w / 2, (z - map.cz) * map.scale + h / 2]; }
  function markers() {
    const d = map.data;
    if (!d) return [];
    const out = [];
    if (d.home) out.push({ ...d.home, type: "home" });
    if (d.build) out.push({ ...d.build, type: "build" });
    if (d.destination) out.push({ ...d.destination, type: "destination" });
    if (map.layers.locations) for (const m of d.locations) out.push({ ...m, type: "spot" });
    if (map.layers.chests) for (const m of d.chests) out.push({ ...m, type: "chest" });
    if (map.layers.resources) for (const m of d.resources) out.push({ ...m, type: "resource" });
    if (map.layers.deaths) for (const m of d.deaths) out.push({ ...m, type: "death" });
    if (d.bob) out.push({ ...d.bob, label: "CobbleBob", type: "bob" });
    return out;
  }
  const sameMarker = (a, b) => a.type === b.type && a.x === b.x && a.y === b.y && a.z === b.z;
  function drawMap() {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width) return;
    const dpr = window.devicePixelRatio || 1;
    const w = rect.width, h = rect.height;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
    const g = canvas.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = css("--empty") || "#12181d";
    g.fillRect(0, 0, w, h);
    // Chunk grid: one line per 16 blocks, fading out when zoomed far.
    const step = 16 * map.scale;
    if (step >= 6) {
      g.strokeStyle = "#ffffff10";
      g.lineWidth = 1;
      g.beginPath();
      const [ox, oz] = project(Math.floor((map.cx - w / 2 / map.scale) / 16) * 16, Math.floor((map.cz - h / 2 / map.scale) / 16) * 16, w, h);
      for (let x = ox; x < w; x += step) { g.moveTo(Math.round(x) + .5, 0); g.lineTo(Math.round(x) + .5, h); }
      for (let y = oz; y < h; y += step) { g.moveTo(0, Math.round(y) + .5); g.lineTo(w, Math.round(y) + .5); }
      g.stroke();
    }
    const d = map.data;
    if (!d) return;
    const line = (points, color, width, dash) => {
      if (points.length < 2) return;
      g.strokeStyle = color; g.lineWidth = width; g.setLineDash(dash); g.lineJoin = "round"; g.lineCap = "round";
      g.beginPath();
      points.forEach(([x, z], i) => { const [px, py] = project(x, z, w, h); if (i) g.lineTo(px, py); else g.moveTo(px, py); });
      g.stroke();
      g.setLineDash([]);
    };
    if (map.layers.trail) line(d.trail, "#2ee6f066", 2, []);
    if (map.layers.path && d.path.length) line(d.bob ? [[d.bob.x, d.bob.z], ...d.path] : d.path, "#f2b84b", 2.5, [6, 5]);
    else if (map.layers.path && d.destination && d.bob) line([[d.bob.x, d.bob.z], [d.destination.x, d.destination.z]], "#f2b84b88", 1.5, [2, 5]);
    const labels = [];
    for (const m of markers()) {
      const [x, y] = project(m.x, m.z, w, h);
      if (x < -20 || y < -20 || x > w + 20 || y > h + 20) continue;
      g.lineWidth = 2;
      if (m.type === "resource") {
        // Solid = open to the sky, outlined = just under the surface,
        // hollow with a dark core = buried: nearby-looking dots may be far below.
        const color = resourceColor(m.label);
        g.fillStyle = color; g.strokeStyle = color; g.globalAlpha = m.depleted ? .4 : 1;
        g.beginPath(); g.arc(x, y, 3.6, 0, Math.PI * 2);
        if (m.depleted) g.stroke(); else g.fill();
        if (!m.depleted && m.exposure === "underground") { g.fillStyle = "#0b1015"; g.beginPath(); g.arc(x, y, 1.7, 0, Math.PI * 2); g.fill(); }
        else if (!m.depleted && m.exposure === "shallow") { g.strokeStyle = "#0b1015"; g.lineWidth = 1.2; g.beginPath(); g.arc(x, y, 2.2, 0, Math.PI * 2); g.stroke(); }
        g.globalAlpha = 1;
      } else if (m.type === "chest") {
        g.fillStyle = "#a0794a"; g.fillRect(x - 3.5, y - 3.5, 7, 7); g.strokeStyle = "#1d252c"; g.lineWidth = 1; g.strokeRect(x - 3.5, y - 3.5, 7, 7);
      } else if (m.type === "death") {
        g.strokeStyle = m.recovered ? "#ef5a5a88" : "#ef5a5a"; g.lineWidth = 2.4;
        g.beginPath(); g.moveTo(x - 4, y - 4); g.lineTo(x + 4, y + 4); g.moveTo(x + 4, y - 4); g.lineTo(x - 4, y + 4); g.stroke();
      } else if (m.type === "spot") {
        g.fillStyle = "#b892ff"; g.beginPath(); g.moveTo(x, y - 5); g.lineTo(x + 5, y); g.lineTo(x, y + 5); g.lineTo(x - 5, y); g.closePath(); g.fill();
        labels.push([m.label, x, y]);
      } else if (m.type === "home") {
        g.fillStyle = "#3ccf7e"; g.beginPath(); g.moveTo(x, y - 7); g.lineTo(x + 7, y); g.lineTo(x + 5, y); g.lineTo(x + 5, y + 6); g.lineTo(x - 5, y + 6); g.lineTo(x - 5, y); g.lineTo(x - 7, y); g.closePath(); g.fill();
        labels.push(["Home", x, y + 4]);
      } else if (m.type === "build") {
        g.strokeStyle = "#ffd166"; g.lineWidth = 2; g.strokeRect(x - 5, y - 5, 10, 10);
      } else if (m.type === "destination") {
        g.strokeStyle = "#f2b84b"; g.lineWidth = 2;
        g.beginPath(); g.arc(x, y, 7, 0, Math.PI * 2); g.moveTo(x + 2.5, y); g.arc(x, y, 2.5, 0, Math.PI * 2); g.stroke();
      } else if (m.type === "bob") {
        // Mineflayer yaw 0 faces north (-z) and grows toward the west.
        const dx = -Math.sin(m.yaw), dz = -Math.cos(m.yaw);
        g.fillStyle = "#2ee6f0"; g.strokeStyle = "#0b1a1c"; g.lineWidth = 1.5;
        g.beginPath(); g.moveTo(x + dx * 9, y + dz * 9); g.lineTo(x - dz * 6 - dx * 5, y + dx * 6 - dz * 5); g.lineTo(x + dz * 6 - dx * 5, y - dx * 6 - dz * 5); g.closePath(); g.fill(); g.stroke();
      }
      if (map.picked && m.x === map.picked.x && m.z === map.picked.z && m.type === map.picked.type) { g.strokeStyle = "#ffffff"; g.lineWidth = 1.5; g.beginPath(); g.arc(x, y, 10, 0, Math.PI * 2); g.stroke(); }
    }
    if (map.scale >= 1.5) {
      g.font = "600 11px Inter, system-ui, sans-serif"; g.textAlign = "center";
      for (const [label, x, y] of labels) { g.fillStyle = "#0b1015cc"; const width = g.measureText(label).width + 8; g.fillRect(x - width / 2, y + 7, width, 15); g.fillStyle = "#e6edf2"; g.fillText(label, x, y + 18); }
    }
    // Scale bar.
    const blocks = [8, 16, 32, 64, 128, 256, 512].find((n) => n * map.scale >= 50) || 512;
    g.fillStyle = "#e6edf2"; g.fillRect(10, h - 14, blocks * map.scale, 2);
    g.font = "10px ui-monospace, monospace"; g.textAlign = "left"; g.fillText(`${blocks} m`, 10, h - 19);
  }
  const KIND = { bob: "CobbleBob", home: "Home", build: "Build site", destination: "Destination", spot: "Place", chest: "Chest", resource: "Resource", death: "Death" };
  const EXPOSURE = {
    surface: ["surface", "Open to the sky — visible from the surface."],
    shallow: ["shallow", "Just under the surface — a block or two overhead."],
    underground: ["underground", "Underground — buried under solid rock or dirt."],
  };
  const vertical = (dy) => Math.abs(dy) < 2 ? "level with Bob" : `${Math.abs(Math.round(dy))} blocks ${dy < 0 ? "below" : "above"} Bob`;
  function markerFacts(m) {
    const d = map.data, bob = d?.bob;
    const facts = [["Coordinates", `${Math.round(m.x)}, ${Math.round(m.y)}, ${Math.round(m.z)}`]];
    if (bob && m.type !== "bob") facts.push(["From Bob", `${Math.round(Math.hypot(m.x - bob.x, m.z - bob.z))} m · ${vertical(m.y - bob.y)}`]);
    if (d?.home && m.type !== "home") facts.push(["From home", `${Math.round(Math.hypot(m.x - d.home.x, m.z - d.home.z))} m`]);
    if (m.type === "bob" && d?.destination) facts.push(["Heading to", `${d.destination.label} · ${Math.round(Math.hypot(d.destination.x - m.x, d.destination.z - m.z))} m`]);
    if (m.type === "resource") facts.push(["Status", m.depleted ? "Depleted" : "Still there when last seen"]);
    if (m.type === "death") facts.push(["Items", m.recovered ? "Recovered" : m.detail ? words(m.detail) : "Not recovered"]);
    else if (m.detail) facts.push(["Kind", words(m.detail)]);
    if (m.at) facts.push([m.type === "death" ? "Died" : "Last seen", since(m.at)]);
    return facts;
  }
  function depthHint(m) {
    if (m.type !== "resource") return null;
    const known = EXPOSURE[m.exposure];
    if (known) return { tone: m.exposure, text: known[1] };
    // Unloaded column: the y level still says a lot in the overworld.
    if (map.data?.dimension === "overworld" && m.y < 50) return { tone: "underground", text: `Probably underground (Y ${Math.round(m.y)}); the blocks above aren't loaded to confirm.` };
    return { tone: "unknown", text: "Depth unknown — the blocks above it aren't loaded." };
  }
  function renderDetail() {
    const m = map.picked;
    $("mapDetail").hidden = !m;
    if (!m) return;
    $("mapDetailKind").textContent = KIND[m.type] || words(m.type);
    $("mapDetailKind").dataset.kind = m.type;
    $("mapDetailTitle").textContent = m.type === "resource" ? words(m.label).replace(/^./, (c) => c.toUpperCase()) : m.label;
    const hint = depthHint(m);
    $("mapDetailDepth").hidden = !hint;
    if (hint) { $("mapDetailDepth").textContent = hint.text; $("mapDetailDepth").dataset.tone = hint.tone; }
    $("mapDetailFacts").replaceChildren(...markerFacts(m).map(([label, value]) => { const row = el("div"); row.append(el("dt", "", label), el("dd", "", value)); return row; }));
  }
  function pick(m) {
    map.picked = m;
    renderDetail();
    if (map.data) renderMapFacts();
    drawMap();
  }
  function renderMapFacts() {
    const d = map.data;
    $("mapDimension").textContent = words(d.dimension || "");
    const bob = d.bob;
    const dest = d.destination;
    $("mapDestination").textContent = dest ? `${dest.label} (${Math.round(dest.x)}, ${Math.round(dest.z)})` : "None right now";
    $("mapDistance").textContent = dest && bob ? `${Math.round(Math.hypot(dest.x - bob.x, dest.z - bob.z))} m` : "—";
    $("mapFromHome").textContent = d.home && bob ? `${Math.round(Math.hypot(d.home.x - bob.x, d.home.z - bob.z))} m` : "—";
    $("mapRoute").textContent = d.path.length ? `${d.path.length} waypoints planned` : dest ? "Planning…" : "No route";
    $("mapInfo").textContent = map.note || (bob ? `CobbleBob at ${Math.round(bob.x)}, ${Math.round(bob.y)}, ${Math.round(bob.z)}. Tap a marker for details.` : "CobbleBob is offline.");
    $("mapFitRoute").disabled = !bob;
    $("mapFitHome").disabled = !d.home;
  }
  function zoom(factor, at) {
    const rect = canvas.getBoundingClientRect();
    const next = Math.max(0.25, Math.min(16, map.scale * factor));
    if (at && !map.follow) {
      const wx = map.cx + (at[0] - rect.width / 2) / map.scale, wz = map.cz + (at[1] - rect.height / 2) / map.scale;
      map.cx = wx - (at[0] - rect.width / 2) / next; map.cz = wz - (at[1] - rect.height / 2) / next;
    }
    map.scale = next;
    drawMap();
  }
  function setFollow(on) {
    map.follow = on;
    if (on) map.note = null;
    $("mapFollow").setAttribute("aria-pressed", String(on));
    if (on && map.data?.bob) { map.cx = map.data.bob.x; map.cz = map.data.bob.z; drawMap(); }
  }
  // Frames a set of world points, leaving room for markers at the edges.
  function fit(points, note) {
    const rect = canvas.getBoundingClientRect();
    if (!points.length || !rect.width) return;
    const xs = points.map((p) => p[0]), zs = points.map((p) => p[1]);
    const minX = Math.min(...xs), maxX = Math.max(...xs), minZ = Math.min(...zs), maxZ = Math.max(...zs);
    const pad = 36;
    const span = Math.max((maxX - minX) / Math.max(1, rect.width - pad * 2), (maxZ - minZ) / Math.max(1, rect.height - pad * 2));
    setFollow(false);
    map.scale = span > 0 ? Math.max(0.25, Math.min(8, 1 / span)) : 6;
    map.cx = (minX + maxX) / 2; map.cz = (minZ + maxZ) / 2;
    map.note = note;
    drawMap();
    if (map.data) renderMapFacts();
  }
  const HOME_AREA = 96;
  $("mapFitRoute").addEventListener("click", () => {
    const d = map.data;
    if (!d?.bob) return;
    const points = [[d.bob.x, d.bob.z]];
    if (d.destination) points.push([d.destination.x, d.destination.z], ...d.path);
    fit(points, d.destination ? `Showing CobbleBob and his destination (${Math.round(Math.hypot(d.destination.x - d.bob.x, d.destination.z - d.bob.z))} m away).` : "CobbleBob has no destination right now.");
  });
  $("mapFitHome").addEventListener("click", () => {
    const d = map.data;
    if (!d?.home) return;
    const near = (m) => Math.hypot(m.x - d.home.x, m.z - d.home.z) <= HOME_AREA;
    const around = [...d.chests, ...d.locations, ...(d.build ? [d.build] : []), ...(d.bob ? [d.bob] : [])].filter(near);
    fit([[d.home.x, d.home.z], [d.home.x - 16, d.home.z - 16], [d.home.x + 16, d.home.z + 16], ...around.map((m) => [m.x, m.z])],
      `Home and ${around.length} nearby ${around.length === 1 ? "marker" : "markers"} within ${HOME_AREA} m.`);
  });
  const mapCard = canvas.closest(".map-card");
  function setExpanded(on) {
    mapCard.classList.toggle("expanded", on);
    document.body.classList.toggle("map-open", on);
    $("mapExpand").setAttribute("aria-pressed", String(on));
    $("mapExpand").textContent = on ? "Close" : "Expand";
    requestAnimationFrame(drawMap);
  }
  $("mapExpand").addEventListener("click", () => setExpanded(!mapCard.classList.contains("expanded")));
  document.addEventListener("keydown", (event) => { if (event.key === "Escape" && mapCard.classList.contains("expanded")) setExpanded(false); });
  $("mapDetailClose").addEventListener("click", () => pick(null));
  $("mapDetailCenter").addEventListener("click", () => { const m = map.picked; if (!m) return; setFollow(m.type === "bob"); map.cx = m.x; map.cz = m.z; drawMap(); });
  $("mapZoomIn").addEventListener("click", () => zoom(1.6));
  $("mapZoomOut").addEventListener("click", () => zoom(1 / 1.6));
  $("mapFollow").addEventListener("click", () => setFollow(!map.follow));
  $("mapHome").addEventListener("click", () => { if (!map.data?.home) return; setFollow(false); map.note = null; map.cx = map.data.home.x; map.cz = map.data.home.z; drawMap(); renderMapFacts(); });
  canvas.addEventListener("wheel", (event) => { event.preventDefault(); const rect = canvas.getBoundingClientRect(); zoom(event.deltaY < 0 ? 1.25 : 0.8, [event.clientX - rect.left, event.clientY - rect.top]); }, { passive: false });
  canvas.addEventListener("pointerdown", (event) => { map.drag = { x: event.clientX, y: event.clientY, cx: map.cx, cz: map.cz, moved: false }; canvas.setPointerCapture(event.pointerId); });
  canvas.addEventListener("pointermove", (event) => {
    const drag = map.drag;
    if (!drag) return;
    const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    if (!drag.moved) { drag.moved = true; setFollow(false); map.note = null; }
    map.cx = drag.cx - dx / map.scale; map.cz = drag.cz - dy / map.scale;
    drawMap();
  });
  canvas.addEventListener("pointerup", (event) => {
    const drag = map.drag;
    map.drag = null;
    if (!drag || drag.moved) return;
    const rect = canvas.getBoundingClientRect();
    const px = event.clientX - rect.left, py = event.clientY - rect.top;
    let best = null, bestDistance = 14;
    for (const m of markers()) {
      const [x, y] = project(m.x, m.z, rect.width, rect.height);
      const distance = Math.hypot(x - px, y - py);
      if (distance < bestDistance) { best = m; bestDistance = distance; }
    }
    pick(best);
  });
  document.querySelectorAll("#mapLegend [data-layer]").forEach((box) => box.addEventListener("change", () => { map.layers[box.dataset.layer] = box.checked; drawMap(); }));
  if (typeof ResizeObserver === "function") new ResizeObserver(() => drawMap()).observe(canvas);

  // ---- History and "since your last visit" ----
  const VISIT_KEY = "cobblebob.lastVisit";
  const readVisit = () => { try { return localStorage.getItem(VISIT_KEY); } catch { return null; } };
  const markVisit = () => { try { localStorage.setItem(VISIT_KEY, new Date().toISOString()); } catch {} };
  let visitChecked = false;
  async function fetchHistory(sinceIso) {
    const response = await fetch(`/api/history${sinceIso ? `?since=${encodeURIComponent(sinceIso)}` : ""}`, { cache: "no-store" });
    if (!response.ok) throw new Error(String(response.status));
    return response.json();
  }
  function summaryLines(history) {
    const s = history.summary;
    const lines = [];
    if (s.buildsFinished.length) lines.push(["build", `Finished ${s.buildsFinished.length === 1 ? `a ${s.buildsFinished[0]}` : `${s.buildsFinished.length} buildings: ${s.buildsFinished.join(", ")}`}`]);
    else if (s.buildsStarted) lines.push(["build", `Started ${s.buildsStarted} build${s.buildsStarted === 1 ? "" : "s"}`]);
    if (s.gathered.length) {
      const top = s.gathered.slice(0, 4).map((g) => `${g.count} ${g.resource}`).join(", ");
      lines.push(["gather", `Gathered ${top}${s.gathered.length > 4 ? ` and ${s.gathered.length - 4} more kinds` : ""}`]);
    }
    if (s.goalsCompleted) lines.push(["goal", `Completed ${s.goalsCompleted} goal${s.goalsCompleted === 1 ? "" : "s"}`]);
    if (s.deaths) lines.push(["death", `Died ${s.deaths === 1 ? "once" : `${s.deaths} times`}${s.killers.length ? ` (${s.killers.join(", ")})` : ""}${s.recoveries ? `, recovered his items ${s.recoveries === 1 ? "once" : `${s.recoveries} times`}` : ""}`]);
    if (s.toolsBroken.length) lines.push(["tool", `Wore out ${s.toolsBroken.join(", ")}`]);
    return lines;
  }
  function problemRows(problems) {
    return problems.map((problem) => {
      const row = el("li", `problem problem-${problem.kind}`);
      row.append(problem.ref ? problemLink(problem.title, problem.ref, "strong") : el("strong", "", problem.title));
      const detail = [problem.detail, problem.since ? since(problem.since) : null].filter(Boolean).join(" · ");
      if (detail) row.append(el("span", "sub", detail));
      return row;
    });
  }
  async function showVisit(previous) {
    try {
      const history = await fetchHistory(previous);
      const lines = summaryLines(history);
      if (!lines.length && !history.unresolved.length) return;
      $("visitWhen").textContent = `You were last here ${since(previous)}. ${history.entries.length ? `${history.entries.length}${history.truncated ? "+" : ""} things happened.` : "Things were quiet."}`;
      $("visitSummary").replaceChildren(...(lines.length ? lines.map(([icon, text]) => { const row = el("li"); row.append(glyph(icon), el("span", "", text)); return row; }) : [el("li", "sub", "No buildings, gathering or deaths.")]));
      $("visitProblemsWrap").hidden = !history.unresolved.length;
      $("visitProblems").replaceChildren(...problemRows(history.unresolved));
      $("visitCard").hidden = false;
    } catch {}
  }
  function checkVisit() {
    if (visitChecked) return;
    visitChecked = true;
    const previous = readVisit();
    markVisit();
    // Only a real absence earns the card; a reload a minute later does not.
    if (previous && Date.now() - Date.parse(previous) > 10 * 60_000) void showVisit(previous);
    setInterval(() => { if (document.visibilityState === "visible") markVisit(); }, 30_000);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") { markVisit(); return; }
      const before = readVisit();
      if (before && Date.now() - Date.parse(before) > 30 * 60_000) void showVisit(before);
      markVisit();
    });
    window.addEventListener("pagehide", markVisit);
  }
  $("visitDismiss").addEventListener("click", () => { $("visitCard").hidden = true; });
  $("visitStory").addEventListener("click", () => { selectTab("story"); void loadHistory(); });
  async function loadHistory() {
    $("historyInfo").textContent = "Loading…";
    try {
      const history = await fetchHistory(null);
      const root = $("history");
      const days = new Map();
      for (const entry of history.entries.slice().reverse()) {
        const day = new Date(entry.at).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
        if (!days.has(day)) days.set(day, []);
        days.get(day).push(entry);
      }
      root.replaceChildren(...[...days].map(([day, entries]) => {
        const group = el("section", "history-day");
        const items = el("ol", "story");
        items.append(...entries.map((entry) => {
          const row = el("li", entry.highlight ? "highlight" : "");
          const time = el("time", "", new Date(entry.at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }));
          time.dateTime = entry.at;
          row.append(glyph(entry.icon), el("span", "", entry.text), time);
          return row;
        }));
        group.append(el("h3", "", day), items);
        return group;
      }));
      $("historyInfo").textContent = history.entries.length ? `The last ${history.entries.length} events, kept across restarts.` : "Nothing recorded yet.";
      if (history.unresolved.length) {
        const wrap = el("div", "history-problems");
        const problems = el("ul", "problems");
        problems.append(...problemRows(history.unresolved));
        wrap.append(el("h3", "", "Still unresolved"), problems);
        root.prepend(wrap);
      }
      $("historyLoad").textContent = "Refresh";
    } catch {
      $("historyInfo").textContent = "History is unavailable right now.";
    }
  }
  $("historyLoad").addEventListener("click", () => { void loadHistory(); });

  void refresh(); setInterval(() => { if (!document.hidden) void refresh(); }, 1000);
  setInterval(() => {
    // Silence counts as a lost connection even while requests hang unanswered.
    if (document.hidden) return;
    if (reachable && lastReceivedAt !== null && Date.now() - lastReceivedAt > STALE_AFTER_MS) markUnreachable();
    else if (!reachable || !botLive) renderFreshness();
  }, 1000);
  // Countdowns tick between state polls too.
  setInterval(() => { if (mode === true) updatePublicButtons(); }, 1000);
})();
