const $ = (id) => document.getElementById(id);
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const apiRoot =
  document.querySelector('meta[name="smooch-api"]')?.content || "./api/";
const scope = "smooch-circle-v1";
const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
let auth,
  state,
  view = "home",
  chosenMood,
  toastTimer,
  pollBusy = false,
  pending = false;
let recorder,
  stream,
  recording = false,
  recordTimer,
  recordingStart,
  media,
  mediaURL,
  incomingURL,
  promptIndex = 0,
  revision = 0;
let tailored = null,
  tailoredKey = null;
let sound,
  armed = false,
  seenTurn,
  draftFor = null,
  preparing = false;
const announce = (msg) => {
  $("notice").textContent = msg;
  $("notice").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($("notice").hidden = true), 4500);
};
const api = async (action, more = {}, raw = false) => {
  const r = await fetch(apiRoot + action, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...auth, ...more }),
  });
  if (!r.ok) throw new Error((await r.json()).error || "Try again.");
  return raw ? r.blob() : r.json();
};
function persist(a) {
  auth = a;
  localStorage.setItem(scope, JSON.stringify(a));
}
const chimePlayer = new Audio("./chime.mp3");
chimePlayer.controls = true;
chimePlayer.preload = "auto";
chimePlayer.setAttribute("aria-label", "Alarm chime preview");
let showChimePlayer = false;
const wakePlayer = new Audio();
wakePlayer.id = "incoming";
wakePlayer.controls = true;
wakePlayer.setAttribute("aria-label", "Incoming voice note");
// Keep the same media element from the bedtime tap through the scheduled ring.
const nightPlayer = new Audio("./chime.mp3");
nightPlayer.preload = "auto";
let nightAt = null,
  nightTimer = null,
  ringing = false,
  screenLock = null,
  pickedUpAt = null;

function showNightStatus() {
  if (!state || state.demo) return;
  const panel = $("nightAlarm");
  panel.hidden = !(ringing || state.me.next);
  $("nightTitle").textContent = ringing
    ? "Good morning."
    : nightAt
      ? "Smooch alarm armed"
      : "Use Smooch as your alarm";
  $("nightInfo").textContent = ringing
    ? "Pick up to stop the chime and hear your note."
    : nightAt
      ? "Set for " +
        pretty(nightAt) +
        ". " +
        (screenLock && !screenLock.released
          ? "Smooch is keeping the screen awake."
          : "Keep the screen awake and Smooch visible.")
      : "Arm it before bed and leave Smooch open with the screen on. Locking the phone or closing the app can silence the alarm.";
  $("nightButton").textContent = ringing
    ? "Pick up"
    : nightAt
      ? "Disarm"
      : "Arm Smooch";
}
async function keepScreenAwake() {
  if (
    !nightAt ||
    document.hidden ||
    (screenLock && !screenLock.released) ||
    !navigator.wakeLock
  )
    return;
  try {
    const lock = await navigator.wakeLock.request("screen");
    if (!nightAt) {
      await lock.release();
      return;
    }
    screenLock = lock;
    lock.addEventListener("release", showNightStatus, { once: true });
  } catch {
    /* Some devices require the user to keep the screen awake manually. */
  }
  showNightStatus();
}
function ringAtWakeTime() {
  if (!nightAt || ringing) return;
  ringing = true;
  nightPlayer.loop = true;
  nightPlayer.currentTime = 0;
  nightPlayer
    .play()
    .catch(() =>
      announce("Your alarm is due. Audio playback was interrupted."),
    );
  if ($("settings").open) $("settings").close();
  showNightStatus();
}
function scheduleNight(at) {
  clearTimeout(nightTimer);
  nightAt = at;
  nightTimer = setTimeout(ringAtWakeTime, Math.max(0, at - Date.now()));
}
function endNight() {
  clearTimeout(nightTimer);
  nightAt = null;
  ringing = false;
  nightPlayer.loop = false;
  nightPlayer.pause();
  screenLock?.release().catch(() => {});
  screenLock = null;
  showNightStatus();
}
$("nightButton").onclick = async () => {
  if (ringing) {
    pickedUpAt = nightAt;
    endNight();
    view = "home";
    render();
    if (incomingURL && state.me.turn?.at === pickedUpAt) {
      pickedUpAt = null;
      wakePlayer.play().catch(() => announce("Tap play to hear your note."));
    }
  } else if (nightAt) {
    endNight();
  } else if (state.me.next) {
    const at = state.me.next;
    // Starting playback on this tap enables the next play on browsers with autoplay restrictions.
    try {
      nightPlayer.currentTime = 0;
      await nightPlayer.play();
      scheduleNight(at);
      showNightStatus();
      await keepScreenAwake();
    } catch {
      announce("Unable to arm audio. Tap Arm Smooch to try again.");
    }
  }
};
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && nightAt) {
    if (Date.now() >= nightAt) ringAtWakeTime();
    keepScreenAwake();
  }
});
function clearDraft() {
  if (mediaURL) URL.revokeObjectURL(mediaURL);
  mediaURL = null;
  media = null;
  draftFor = null;
}
function setState(s) {
  const changed =
    state?.me?.turn?.id !== s.me.turn?.id || state?.me?.id !== s.me.id;
  if (changed) {
    cancelCue();
    clearDraft();
    seenTurn = null;
    wakePlayer.pause();
    wakePlayer.removeAttribute("src");
    wakePlayer.load();
    promptIndex = 0;
    revision++;
    if (incomingURL) URL.revokeObjectURL(incomingURL);
    incomingURL = null;
  }
  state = s;
  if (nightAt && !ringing) {
    if (s.me.turn?.at === nightAt) ringAtWakeTime();
    else if (s.me.next && s.me.next !== nightAt) scheduleNight(s.me.next);
    else if (!s.me.next) endNight();
  }
  showNightStatus();
  if (auth.member !== s.me.id) persist({ ...auth, member: s.me.id });
  const key = s.to
    ? [s.me.turn.id, s.me.mood, s.to.id, s.to.mood].join("/")
    : null;
  if (key !== tailoredKey) {
    tailoredKey = key;
    tailored = null;
    promptIndex = 0;
    if (key && !s.me.turn?.opening)
      api("prompt", { turn: s.me.turn.id, to: s.to.id })
        .then(({ question }) => {
          if (tailoredKey !== key || !question) return;
          tailored = question;
          const quote = document.querySelector(".quote");
          if (quote && !recording && !preparing && !media && !promptIndex)
            quote.textContent = question;
        })
        .catch(() => {});
  }
  render();
  if (!s.me.turn?.opening && s.me.turn?.id && seenTurn !== s.me.turn.id) {
    seenTurn = s.me.turn.id;
    loadNote(s.me.turn).catch((e) => announce(e.message));
  }
}
function pretty(at, z = state.me.zone) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: z,
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(at);
}
const waveform =
  '<span class="wave" aria-hidden="true">' +
  [8, 13, 22, 16, 30, 21, 13, 25, 31, 18, 10, 19, 24, 13, 7]
    .map((h) => '<i style="height:' + h + 'px"></i>')
    .join("") +
  "</span>";
let cueTimer = null;
function cancelCue() {
  clearInterval(cueTimer);
  cueTimer = null;
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden && cueTimer) {
    cancelCue();
    render();
  }
});
function receiverCard() {
  const to = state.to;
  if (!to)
    return '<section class="card personal"><h2>Waiting for a friend’s alarm</h2><p>Your turn stays open. A friend can set their next wake-up in the circle.</p></section>';
  const questions = tailored ? [tailored, ...to.prompts] : to.prompts;
  const changed =
    draftFor && (draftFor.id !== to.id || draftFor.next !== to.next);
  return (
    '<section class="card personal"><div class="eyebrow">Pass it on</div><h2>Record for ' +
    esc(to.name) +
    "</h2><p>Wants to wake up feeling <strong>" +
    esc(to.mood === "A riddle" ? "puzzled" : to.mood.toLowerCase()) +
    '</strong>.</p><blockquote class="quote">' +
    esc(questions[promptIndex % questions.length]) +
    '</blockquote><button class="textbtn" data-do="prompt">Another prompt</button><div class="actions">' +
    (media
      ? '<audio aria-label="Preview your recording" controls src="' +
        mediaURL +
        '"></audio><button class="primary" data-do="send" ' +
        (changed ? "disabled" : "") +
        ">Send to " +
        esc(to.name) +
        '</button><button class="quiet" data-do="discard">Record again</button>'
      : '<button class="record" data-do="' +
        (recording ? "stop" : "record") +
        '">' +
        (recording ? "■ &nbsp; Stop recording" : "● &nbsp; Record a note") +
        "</button>") +
    (!state.demo && !state.me.turn.opening && !recording && !media
      ? '<button class="quiet" data-do="' +
        (cueTimer ? "cancelcue" : "cue") +
        '">' +
        (cueTimer ? "Cancel countdown" : "Record after 20 seconds") +
        "</button>"
      : "") +
    "</div>" +
    (changed
      ? "<p>The next alarm changed. Record a fresh note for this friend.</p>"
      : "") +
    '<p class="fine" id="recStatus">' +
    (recording ? "Recording…" : "Up to one minute") +
    "</p></section>"
  );
}
function home() {
  const m = state.me,
    turn = m.turn;
  const time = turn?.at || m.next;
  const t = time ? pretty(time).split(/\s+/) : ["—", ""];
  const label = turn
    ? "Your wake-up"
    : m.next
      ? "Your next alarm"
      : "Your alarm";
  const hero =
    '<section class="hero"><div class="herocopy"><div class="eyebrow">' +
    label +
    '</div><div class="display">' +
    esc(t[0]) +
    "<small>" +
    esc(t[1]) +
    '</small></div><button class="pill" data-do="edit">' +
    (time ? "Edit alarm" : "Set alarm") +
    ' ↗</button></div><div class="art" aria-hidden="true"><i class="cloud"></i><div class="sun"><i class="smile"></i></div><i class="hill"></i><i class="hill2"></i></div></section>';
  const incoming = turn?.note;
  const arrival =
    '<section class="card note"><div class="row"><div class="eyebrow">Waiting for you</div>' +
    waveform +
    "</div><h2>" +
    (incoming
      ? incoming.sample
        ? "A sample wake-up"
        : "From " + esc(incoming.sender)
      : "Good morning, " + esc(m.name)) +
    "</h2><p>" +
    (incoming?.sample
      ? "A narrated example to start your rehearsal."
      : incoming
        ? "Your friend left you a voice note."
        : "Your turn is here. You can start the circle with the first note.") +
    "</p>" +
    (incoming
      ? '<audio id="incoming" controls aria-label="Incoming voice note" ' +
        (incomingURL ? 'src="' + incomingURL + '"' : "") +
        "></audio>"
      : '<button class="quiet" data-do="chime">Play chime</button>') +
    "</section>";
  const rehearsal = state.demo;
  const standby =
    '<section class="card personal"><div class="eyebrow">Wake-up mood</div><h2>' +
    esc(m.mood) +
    '</h2><p>Your friend gets a recording prompt inspired by your choice.</p><button class="quiet" data-do="edit">Change mood</button></section><section class="card"><div class="eyebrow">' +
    (rehearsal ? "Three-person rehearsal" : "Alarm sound") +
    "</div><h2>" +
    (rehearsal ? "Try a morning" : "Smooch chime") +
    "</h2><p>" +
    (rehearsal
      ? "Jump to the next alarm and take that friend’s turn."
      : "Preview the chime you will hear at your Smooch alarm time.") +
    '</p><button class="primary" data-do="' +
    (rehearsal ? "advance" : "arm") +
    '">' +
    (rehearsal ? "Wake next friend →" : "Test sound") +
    "</button></section>";
  return (
    '<div class="eyebrow">' +
    (rehearsal ? "Rehearsal" : "Your private circle") +
    " · " +
    state.members.length +
    " friends</div><h1>" +
    (turn ? "Good morning, " : "Hello, ") +
    esc(m.name) +
    ".</h1>" +
    hero +
    '<div class="split">' +
    (turn
      ? (turn.opening ? "" : arrival) + receiverCard()
      : standby +
        (state.canSeed
          ? '<section class="card"><h2>Tonight’s first note</h2><p>Leave a wake-up for whoever rings first tomorrow.</p><button class="quiet" data-do="seed">Leave the opening note</button></section>'
          : "")) +
    "</div>"
  );
}
function circle() {
  const rows = state.members
    .map(
      (m) =>
        '<div class="person"><span class="avatar">' +
        esc(Array.from(m.name)[0]) +
        "</span><span>" +
        esc(m.name) +
        (m.id === state.me.id ? " <small>Your seat</small>" : "") +
        "</span>" +
        (state.demo && m.id !== state.me.id
          ? '<button class="quiet" data-do="switch" data-id="' +
            m.id +
            '">Try this seat</button>'
          : "") +
        (m.invite
          ? '<button class="quiet" data-do="invite" data-id="' +
            m.id +
            '">Copy invite</button><button class="textbtn" data-do="remove" data-id="' +
            m.id +
            '">Remove</button>'
          : "") +
        "</div>",
    )
    .join("");
  return (
    '<div class="slim"><div class="eyebrow">' +
    (state.demo ? "Rehearsal" : "Private group") +
    '</div><h1>Your circle.</h1><section class="card"><h2>Friends</h2><p>' +
    (state.demo
      ? "Try any seat to set its alarm. Advancing the rehearsal switches to the friend waking up."
      : "Each friend sets their own alarm and sees who to record for when they wake up.") +
    "</p>" +
    rows +
    (!state.demo && state.admin && state.members.length < 8
      ? '<button class="quiet" data-do="add">Add a friend</button>'
      : "") +
    "</section>" +
    (state.demo
      ? '<section class="card" style="margin-top:16px"><h2>Try it with friends</h2><p>Start a private circle with real alarm times and a personal invite for each friend. Each friend joins from their own phone.</p><button class="primary" data-do="live">Create private circle</button> <button class="quiet" data-do="join">Paste personal invite</button></section>'
      : "") +
    "</div>"
  );
}
function render() {
  $("homeTab").className = view === "home" ? "on" : "";
  $("circleTab").className = view === "circle" ? "on" : "";
  const playing = !wakePlayer.paused;
  $("app").innerHTML = view === "home" ? home() : circle();
  const slot = $("incoming");
  if (slot) {
    slot.replaceWith(wakePlayer);
    if (playing) wakePlayer.play().catch(() => {});
  } else wakePlayer.pause();
  if (showChimePlayer) attachChimePlayer();
}
function attachChimePlayer() {
  const button = document.querySelector('[data-do="arm"], [data-do="chime"]');
  if (button && button.nextElementSibling !== chimePlayer)
    button.after(chimePlayer);
}
function playAlarmChime() {
  chimePlayer.currentTime = 0;
  return chimePlayer.play();
}
async function loadNote(turn) {
  const rev = revision;
  const note = turn.note;
  if (!note) {
    if (armed && state.demo) {
      try {
        await playAlarmChime();
      } catch {
        announce("Tap Play chime to hear your alarm.");
      }
    }
    return;
  }
  const blob = note.sample
    ? await fetch("./demo.mp3").then((r) => r.blob())
    : await api("audio", { clip: note.clip }, true);
  if (rev !== revision) return;
  incomingURL = URL.createObjectURL(blob);
  wakePlayer.src = incomingURL;
  if ((armed && state.demo) || pickedUpAt === turn.at) {
    pickedUpAt = null;
    try {
      await wakePlayer.play();
    } catch {
      announce("Tap play to hear your wake-up note.");
    }
  }
}
function playRecordingCue() {
  for (const [i, hz] of [523.25, 659.25, 783.99].entries()) {
    const oscillator = sound.createOscillator(),
      gain = sound.createGain(),
      start = sound.currentTime + i * 0.23;
    oscillator.frequency.value = hz;
    gain.gain.setValueAtTime(0.001, start);
    gain.gain.exponentialRampToValueAtTime(0.12, start + 0.025);
    gain.gain.exponentialRampToValueAtTime(0.001, start + 0.6);
    oscillator.connect(gain);
    gain.connect(sound.destination);
    oscillator.start(start);
    oscillator.stop(start + 0.65);
  }
}
async function enable() {
  sound ??= new (window.AudioContext || window.webkitAudioContext)();
  await sound.resume();
  armed = true;
}
function openSettings() {
  const m = state.me;
  $("personName").value = m.name;
  $("alarmTime").value = m.time;
  $("repeat").checked = m.repeat;
  chosenMood = m.mood;
  paintMoods();
  $("settings").showModal();
}
function paintMoods() {
  $("moodOptions").innerHTML = state.moods
    .map(
      (x) =>
        '<button class="quiet ' +
        (chosenMood === x ? "on" : "") +
        '" type="button" aria-pressed="' +
        (chosenMood === x) +
        '" data-mood="' +
        esc(x) +
        '">' +
        esc(x) +
        "</button>",
    )
    .join("");
}
$("moodOptions").onclick = (e) => {
  if (e.target.dataset.mood) {
    chosenMood = e.target.dataset.mood;
    paintMoods();
  }
};
$("closeSettings").onclick = () => $("settings").close();
$("settingsForm").onsubmit = async (e) => {
  e.preventDefault();
  if (pending) return;
  pending = true;
  try {
    setState(
      await api("settings", {
        name: $("personName").value,
        time: $("alarmTime").value,
        repeat: $("repeat").checked,
        mood: chosenMood,
        zone,
      }),
    );
    $("settings").close();
    announce("Alarm saved.");
  } catch (e) {
    announce(e.message);
  } finally {
    pending = false;
  }
};
function navigate(v) {
  cancelCue();
  if (!state) return;
  if (recording || preparing) {
    announce("Finish your recording first.");
    return;
  }
  view = v;
  render();
}
$("homeTab").onclick = () => navigate("home");
$("circleTab").onclick = () => navigate("circle");
async function record() {
  if (!window.MediaRecorder || !navigator.mediaDevices)
    throw new Error(
      "Open the HTTPS preview in a browser with microphone access.",
    );
  wakePlayer.pause();
  preparing = true;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const mime = [
      "audio/mp4",
      "audio/webm;codecs=opus",
      "audio/webm",
      "audio/ogg;codecs=opus",
    ].find((x) => MediaRecorder.isTypeSupported(x));
    recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    const chunks = [];
    draftFor = { id: state.to.id, next: state.to.next };
    recorder.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data);
    };
    recorder.onstop = () => {
      clearInterval(recordTimer);
      recording = false;
      stream.getTracks().forEach((t) => t.stop());
      if (chunks.length) {
        media = new Blob(chunks, { type: recorder.mimeType });
        mediaURL = URL.createObjectURL(media);
      } else announce("The recording was empty. Try again.");
      render();
    };
    recorder.start();
    recording = true;
    recordingStart = Date.now();
    render();
    recordTimer = setInterval(() => {
      const seconds = Math.floor((Date.now() - recordingStart) / 1000);
      if ($("recStatus"))
        $("recStatus").textContent = "Recording · " + seconds + "s / 60s";
      if (seconds >= 60 && recorder.state === "recording") recorder.stop();
    }, 300);
  } catch (e) {
    stream?.getTracks().forEach((t) => t.stop());
    throw e;
  } finally {
    preparing = false;
  }
}
const toBase64 = (blob) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(",")[1]);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
$("app").onclick = async (e) => {
  const el = e.target.closest("[data-do]");
  if (!el || pending) return;
  const a = el.dataset.do;
  if (recording && a !== "stop") {
    announce("Stop recording first.");
    return;
  }
  pending = true;
  try {
    switch (a) {
      case "seed":
        setState(await api("seed"));
        break;
      case "edit":
        cancelCue();
        openSettings();
        break;
      case "arm":
      case "chime":
        showChimePlayer = true;
        attachChimePlayer();
        try {
          await playAlarmChime();
          armed = true;
        } catch {
          announce("Tap play on the audio control to hear the chime.");
        }
        break;
      case "advance":
        await enable();
        setState(await api("advance"));
        break;
      case "prompt":
        promptIndex++;
        render();
        break;
      case "cue": {
        // Request microphone access on the tap so a permission prompt cannot obscure the cue.
        const permission = await navigator.mediaDevices.getUserMedia({
          audio: true,
        });
        permission.getTracks().forEach((track) => track.stop());
        await enable();
        wakePlayer.pause();
        const recipient = state.to.id,
          turn = state.me.turn.id,
          due = Date.now() + 20000;
        const update = async () => {
          if (
            view !== "home" ||
            document.hidden ||
            state.to?.id !== recipient ||
            state.me.turn?.id !== turn
          ) {
            cancelCue();
            render();
            return;
          }
          const seconds = Math.ceil((due - Date.now()) / 1000);
          if (seconds > 0) {
            if ($("recStatus"))
              $("recStatus").textContent =
                "Recording begins in " + seconds + " seconds.";
            return;
          }
          cancelCue();
          playRecordingCue();
          try {
            await record();
          } catch (e) {
            render();
            announce(e.message);
          }
        };
        cueTimer = setInterval(update, 250);
        render();
        await update();
        break;
      }
      case "cancelcue":
        cancelCue();
        render();
        break;
      case "record":
        cancelCue();
        await record();
        break;
      case "stop":
        if (recorder.state === "recording") recorder.stop();
        break;
      case "discard":
        clearDraft();
        render();
        break;
      case "send": {
        const name = state.to.name;
        setState(
          await api("send", {
            turn: state.me.turn.id,
            to: draftFor.id,
            next: draftFor.next,
            mime: media.type,
            audio: await toBase64(media),
          }),
        );
        announce("Voice note sent to " + name + ".");
        break;
      }
      case "switch": {
        setState(await api("state", { member: el.dataset.id }));
        view = "home";
        render();
        break;
      }
      case "live": {
        persist(await api("create", { mode: "live", zone }));
        view = "circle";
        setState(await api("state"));
        openSettings();
        break;
      }
      case "join": {
        const entry = window.prompt("Paste your personal Smooch invite");
        if (!entry) break;
        const url = new URL(entry.trim());
        if (!(await joinInvite(new URLSearchParams(url.hash.slice(1)))))
          throw Error("Use a personal invite from this Smooch site.");
        location.reload();
        break;
      }
      case "invite": {
        const m = state.members.find((x) => x.id === el.dataset.id),
          url = new URL("./", location.href);
        url.hash = new URLSearchParams({
          circle: auth.id,
          invite: m.invite,
        }).toString();
        try {
          await navigator.clipboard.writeText(url.href);
          announce("Personal invite copied.");
        } catch {
          window.prompt("Copy this personal invite", url.href);
        }
        break;
      }
      case "remove": {
        const m = state.members.find((x) => x.id === el.dataset.id);
        if (confirm("Remove " + m.name + " and revoke their invite?"))
          setState(await api("remove", { who: m.id }));
        break;
      }
      case "add": {
        const name = window.prompt("Friend’s name");
        if (name?.trim()) setState(await api("add", { name }));
        break;
      }
    }
  } catch (e) {
    announce(e.message);
    if (a === "send") setState(await api("state"));
  } finally {
    pending = false;
  }
};
async function joinInvite(hash) {
  if (!hash.get("circle") || !hash.get("invite")) return false;
  const invite = { id: hash.get("circle"), key: hash.get("invite") };
  const check = await api("state", invite);
  persist({ ...invite, member: check.me.id });
  return true;
}
async function boot() {
  const hash = new URLSearchParams(location.hash.slice(1));
  if (await joinInvite(hash)) {
    history.replaceState(null, "", location.pathname);
  } else {
    auth = JSON.parse(localStorage.getItem(scope) || "null");
  }
  if (!auth) {
    try {
      persist(await api("create", { mode: "demo", zone }));
    } catch (e) {
      $("app").innerHTML =
        '<h1>Join your morning circle.</h1><p>Paste the personal invite Shawn shared with you.</p><button class="primary" data-do="join">Paste personal invite</button>';
      return;
    }
  }
  setState(await api("state"));
  if (!state.demo && !state.me.next && !state.me.turn) openSettings();
  setInterval(async () => {
    if (pollBusy || pending || preparing || recording || $("settings").open)
      return;
    pollBusy = true;
    try {
      const fresh = await api("state");
      if (
        !pending &&
        !recording &&
        !preparing &&
        fresh.circle === state.circle &&
        fresh.me.id === state.me.id &&
        JSON.stringify({ ...fresh, clock: 0 }) !==
          JSON.stringify({ ...state, clock: 0 })
      )
        setState(fresh);
    } catch {
    } finally {
      pollBusy = false;
    }
  }, 1500);
}
boot().catch((e) => {
  $("app").textContent = e.message;
});
