// ============================================================
// FamilyRing Cloud Server v4
// Based on proven Base44/Telnyx Call Control API v2 approach
// Runs 24/7 on Railway — no computer needed
// ============================================================
require('dotenv').config();
const express = require('express');
const cors    = require('cors');
const app     = express();

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(cors());

const APP_TOKEN = process.env.APP_TOKEN || '';
// ── ACCESS CONTROL ──────────────────────────────────────────────────────
// Telnyx webhooks, public audio files and the app shell stay open. Everything
// else under /api needs the APP_TOKEN (header x-app-token or ?t=).
function tokenOk(req){
  if(!APP_TOKEN) return true;
  const t = req.get('x-app-token') || req.query.t || '';
  return t === APP_TOKEN;
}
app.use('/api', (req,res,next)=>{
  if(req.method==='GET' && /^\/audio\/[^/]+$/.test(req.path)) return next(); // Telnyx fetches these
  if(req.method==='OPTIONS') return next();
  if(tokenOk(req)) return next();
  res.status(401).json({error:'unauthorized'});
});
if(!APP_TOKEN) console.warn('⚠️  APP_TOKEN is not set - your API is open to anyone with the URL!');


const TELNYX_API_KEY = process.env.TELNYX_API_KEY || '';
const TELNYX_FROM    = normalizePhone(process.env.TELNYX_FROM_NUMBER || '');
const TELNYX_CONN_ID = process.env.TELNYX_CONNECTION_ID || '';
const SERVER_URL     = (process.env.SERVER_URL || '').replace(/\/$/, '');

// Persist data to file so it survives server restarts within a session
const fs   = require('fs');
const path = require('path');
// Put DATA_DIR on a persistent volume (Railway: mount a Volume at /data).
const DATA_DIR  = process.env.DATA_DIR || (fs.existsSync('/data') ? '/data' : path.join(__dirname, 'data'));
fs.mkdirSync(path.join(DATA_DIR, 'state'), { recursive: true });
const DATA_FILE = path.join(DATA_DIR, 'familyring_data.json');
console.log('DATA_DIR =', DATA_DIR);

function loadData() {
  try {
    if (require('fs').existsSync(DATA_FILE)) {
      const d = JSON.parse(require('fs').readFileSync(DATA_FILE, 'utf8'));
      console.log(`📂 Loaded persisted data: ${d.contacts?.length||0} contacts, ${d.audioLib?.length||0} audio files`);
      return d;
    }
  } catch(e) { console.log('No persisted data found, starting fresh'); }
  return null;
}

function saveData() {
  try {
    require('fs').writeFileSync(DATA_FILE, JSON.stringify({
      contacts: DATA.contacts,
      audioLib: DATA.audioLib,
      ivrSettings: DATA.ivrSettings,
      scheduled: DATA.scheduled.filter(s=>s.status==='pending' || Date.now()-new Date(s.scheduledFor).getTime() < 7*86400000),
      inboundSms: DATA.inboundSms.slice(-200),
      tasks: DATA.tasks,
      broadcasts: DATA.broadcasts.slice(-300),
      callLog: DATA.callLog.slice(-2000),
      voicemails: DATA.voicemails,
    }));
  } catch(e) { console.error('Save data error:', e.message); }
}

const _saved = loadData();
const DATA = {
  contacts:    _saved?.contacts    || [],
  audioLib:    _saved?.audioLib    || [],
  ivrSettings: _saved?.ivrSettings || { greetingId: null, line2Id: null, press3Id: null, broadcastPin: process.env.BROADCAST_PIN || '1234' },
  broadcasts:  _saved?.broadcasts  || [],
  callLog:     _saved?.callLog     || [],
  voicemails:  _saved?.voicemails  || [],
  inboundSms:  _saved?.inboundSms  || [],
  scheduled:   _saved?.scheduled   || [],
  tasks:       _saved?.tasks       || [],
};
// Rebuild public audio links from the current SERVER_URL (stored links go stale if the address changes)
if (SERVER_URL) DATA.audioLib.forEach(a => { a.publicUrl = `${SERVER_URL}/api/audio/${a.id}`; });

// Ensure PIN from env takes precedence if set
if (process.env.BROADCAST_PIN) DATA.ivrSettings.broadcastPin = process.env.BROADCAST_PIN;

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2,7);
function normalizePhone(p) {
  if (!p) return '';
  let c = p.replace(/[^\d+]/g, '');
  if (c.startsWith('+')) return c;
  if (c.length === 10) return '+1' + c;
  if (c.length === 11 && c.startsWith('1')) return '+' + c;
  return '+' + c;
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function enc(o) { return Buffer.from(JSON.stringify(o)).toString('base64'); }
function dec(s) { try { return JSON.parse(Buffer.from(s||'','base64').toString()); } catch { return {}; } }
function getAudio(id) { return id ? DATA.audioLib.find(a => a.id === id) : null; }
function matchName(num) { const d=(num||'').replace(/\D/g,''); return DATA.contacts.find(c=>(c.phone||'').replace(/\D/g,'')===d)?.name||''; }

// Return the list of recipients for a task. New countdown tasks store a
// `recipients` array; legacy tasks (single-recipient) only have phone/name.
// This helper unifies them so the scheduler can loop the same way for both.
function taskRecipients(task) {
  if (Array.isArray(task.recipients) && task.recipients.length) return task.recipients;
  if (task.phone) return [{ phone: task.phone, name: task.name||task.phone, contactId: task.contactId||null }];
  return [];
}

// Compute live broadcast stats from the authoritative call log.
// Single source of truth: the counts you see ALWAYS reflect what the call log
// actually contains. No drift, no orphans, no incrementer bugs.
//
// To handle the orphan-broadcast bug from older data: if no call records match
// this broadcast's id, check for a sibling broadcast (same audioName, startTime
// within 60 seconds) and use its calls instead. That recovers the historical
// "answered" numbers for broadcasts whose calls were tagged with the wrong id.
function computeBroadcastStats(br) {
  if (!br) return null;
  let calls = DATA.callLog.filter(c => c.broadcastId === br.id && c.direction === 'outbound');
  let usedFallback = false;

  if (!calls.length) {
    // Orphan recovery: look for a sibling broadcast within ±60s with same audio
    const myStart = br.startTime ? new Date(br.startTime).getTime() : null;
    if (myStart) {
      const sibling = DATA.broadcasts.find(b =>
        b.id !== br.id &&
        b.audioName === br.audioName &&
        b.startTime &&
        Math.abs(new Date(b.startTime).getTime() - myStart) <= 60000
      );
      if (sibling) {
        const siblingCalls = DATA.callLog.filter(c => c.broadcastId === sibling.id && c.direction === 'outbound');
        if (siblingCalls.length) { calls = siblingCalls; usedFallback = true; }
      }
    }
  }

  const answered = calls.filter(c => c.status === 'answered').length;
  const missed = calls.filter(c => c.status !== 'answered').length;
  const completed = answered + missed;
  const total = br.totalContacts || 0;
  // Pending = total - attempted (calls not even started yet by the loop)
  const attempted = typeof br.attempted === 'number' ? br.attempted : completed;
  const pending = Math.max(0, total - attempted);
  // Ringing = attempted but no hangup yet
  const ringing = Math.max(0, attempted - completed - (br.failedToStart||0));

  return {
    total, answered, missed, attempted, pending, ringing,
    failedToStart: br.failedToStart||0,
    completedRatio: total > 0 ? (completed/total) : 0,
    usedFallback,
  };
}

// Decorate a broadcast record with live stats. Use this in any endpoint that
// returns broadcasts to the UI.
function enrichBroadcast(br) {
  if (!br) return br;
  const stats = computeBroadcastStats(br);
  return {
    ...br,
    answered: stats.answered,
    missed: stats.missed,
    attempted: stats.attempted,
    pending: stats.pending,
    ringing: stats.ringing,
    failedToStart: stats.failedToStart,
    _statsFromFallback: stats.usedFallback,
  };
}

// Compute Unix-ms timestamp for "tomorrow at HH:MM in America/New_York".
// Used by countdown task scheduler so reminders go out at the chosen ET time daily.
function nextSendAtEastern(hour, minute) {
  // Get current ET date components
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year:'numeric', month:'2-digit', day:'2-digit',
    hour:'2-digit', minute:'2-digit', hour12:false
  });
  const parts = fmt.formatToParts(new Date()).reduce((a,p)=>{a[p.type]=p.value;return a;}, {});
  const etYear = parseInt(parts.year);
  const etMonth = parseInt(parts.month);
  const etDay = parseInt(parts.day);
  // Build a date for tomorrow at hour:minute ET. We construct using UTC offset of -5 (EST) or -4 (EDT).
  // Easier approach: use toLocaleString trick to find what UTC instant corresponds to ET hour:minute tomorrow.
  // Start with tomorrow's date in ET
  const tomorrow = new Date(Date.UTC(etYear, etMonth-1, etDay)+86400000);
  const ty = tomorrow.getUTCFullYear();
  const tm = tomorrow.getUTCMonth();
  const td = tomorrow.getUTCDate();
  // Iterate hours of UTC to find the one that maps to hour:minute ET on that date
  for(let utcH=0; utcH<48; utcH++){
    const candidate = new Date(Date.UTC(ty, tm, td, utcH, minute, 0));
    const cf = fmt.formatToParts(candidate).reduce((a,p)=>{a[p.type]=p.value;return a;}, {});
    if(parseInt(cf.year)===ty && parseInt(cf.month)===tm+1 && parseInt(cf.day)===td
       && parseInt(cf.hour)===hour && parseInt(cf.minute)===minute){
      return candidate.getTime();
    }
  }
  // Fallback: 24h from now
  return Date.now() + 86400000;
}

async function cmd(ccid, action, body={}) {
  console.log(`[CMD] ${action} ${ccid?.slice(0,18)}`);
  const r = await fetch(`https://api.telnyx.com/v2/calls/${ccid}/actions/${action}`, {
    method:'POST',
    headers:{'Authorization':`Bearer ${TELNYX_API_KEY}`,'Content-Type':'application/json'},
    body:JSON.stringify(body),
  });
  if (!r.ok) console.error(`[CMD] ${action} FAILED:`, (await r.text()).slice(0,200));
  return r.ok;
}


// Download a call recording and keep it as a normal audio-library entry so it can be broadcast later.
async function saveRecordingAsAudio(vm) {
  if (vm.audioId && getAudio(vm.audioId)?.data) return getAudio(vm.audioId);
  if (!vm.recordingUrl) return null;
  const r = await fetch(vm.recordingUrl, {
    headers: vm.recordingUrl.includes('api.telnyx.com') ? {'Authorization': `Bearer ${TELNYX_API_KEY}`} : {}
  });
  if (!r.ok) throw new Error('download failed HTTP ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  if (vm.discarded) return null;
  const id = uid();
  const when = new Date(vm.date).toLocaleString('en-US',{timeZone:'America/New_York',month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});
  const entry = { id, name: `Announcement ${vm.name || vm.from || ''} ${when}`.replace(/\s+/g,' ').trim(),
    data: 'data:audio/mpeg;base64,' + buf.toString('base64'), type: 'audio/mpeg',
    publicUrl: `${SERVER_URL}/api/audio/${id}`, isBroadcast: true, date: new Date().toLocaleDateString() };
  DATA.audioLib.push(entry);
  vm.audioId = id;
  saveData();
  console.log(`[ANN] Saved announcement audio (${Math.round(buf.length/1024)}KB) from ${vm.from}`);
  return entry;
}

// Start a caller recording and, at the same moment, text the "live alert" number
async function startIvrRecording(ccid, step, caller) {
  liveAlert(step, caller).catch(()=>{});   // fire-and-forget, never delays the caller
  // Callers must never be cut off while they are still talking: up to 5 minutes, and a pause of up to
  // 30 seconds of silence does NOT end the recording. The caller just hangs up when finished.
  await cmd(ccid,'record_start',{format:'mp3',channels:'single',play_beep:true,max_length:300,timeout_secs:30,
    client_state:enc({mode:'inbound_ivr',step,callerPhone:caller})});
}
function liveAlertPhones() {
  const raw = DATA.ivrSettings.liveAlertPhone || process.env.LIVE_ALERT_PHONE || '';
  return String(raw).split(/[,;\n]/).map(x=>x.trim()).filter(Boolean).map(normalizePhone).filter(Boolean);
}
function liveAlertMethod() { return DATA.ivrSettings.liveAlertMethod || process.env.LIVE_ALERT_METHOD || 'call'; }
function spokenNumber(n) { return String(n||'').replace(/\D/g,'').replace(/^1(\d{10})$/,'$1').split('').join(' '); }
async function liveAlert(step, caller, test=false) {
  const phones = liveAlertPhones();
  if (!phones.length) return;
  const method = liveAlertMethod();
  const nm = test ? '' : matchName(caller);
  const known = nm && nm !== caller;
  const what = step === 'recording_announcement' ? 'an announcement on option 3' : 'a voicemail on option 2';
  const who = known ? `${nm} (${caller})` : (caller || 'an unknown caller');
  const smsText = test ? 'FamilyRing LIVE test: this is how the live alert will reach you.' : `FamilyRing LIVE: ${who} is recording ${what} right now.`;
  const spoken = test ? 'This is a test of your Family Ring live alert. Goodbye.'
    : `Family Ring alert. ${known ? nm : 'A caller, number ' + spokenNumber(caller)}, is recording ${what} right now. Goodbye.`;
  for (const to of phones) {
    if (method === 'sms' || method === 'both') {
      try {
        const r = await fetch('https://api.telnyx.com/v2/messages',{method:'POST',
          headers:{'Authorization':`Bearer ${TELNYX_API_KEY}`,'Content-Type':'application/json'},
          body:JSON.stringify({from:TELNYX_FROM,to,text:smsText})});
        console.log(r.ok?`[LIVE] text sent to ${to}`:`[LIVE] text to ${to} failed: ${(await r.text()).slice(0,120)}`);
      } catch(e){ console.error('[LIVE] text error:',e.message); }
    }
    if (method === 'call' || method === 'both') {
      try {
        const r = await fetch('https://api.telnyx.com/v2/calls',{method:'POST',
          headers:{'Authorization':`Bearer ${TELNYX_API_KEY}`,'Content-Type':'application/json'},
          body:JSON.stringify({connection_id:TELNYX_CONN_ID,to,from:TELNYX_FROM,
            client_state:enc({mode:'live_alert',payload:spoken}),timeout_secs:30})});
        console.log(r.ok?`[LIVE] calling ${to}`:`[LIVE] call to ${to} failed: ${(await r.text()).slice(0,120)}`);
      } catch(e){ console.error('[LIVE] call error:',e.message); }
    }
  }
}
// Webhook events for the outbound "live alert" call: speak the alert (twice), then hang up
async function handleLiveAlertCall(type, ccid, state) {
  if (type === 'call.answered') {
    await cmd(ccid,'speak',{payload:state.payload,voice:'female',language:'en-US',client_state:enc({mode:'live_alert',payload:state.payload,done:1})});
  } else if (type === 'call.speak.ended') {
    await cmd(ccid,'hangup',{});
  }
}

const RECORDING_BUFFER = new Map();
async function handleInbound(type, payload, ccid, state) {
  const caller  = state.callerPhone || payload?.from || 'Unknown';
  const greeting = getAudio(DATA.ivrSettings.greetingId);
  const line2    = getAudio(DATA.ivrSettings.line2Id);

  if (type === 'call.initiated') {
    console.log(`[IVR] Incoming from ${caller}`);
    await cmd(ccid, 'answer', { client_state: enc({ mode:'inbound_ivr', step:'answering', callerPhone:caller, callStart:Date.now() }) });

  } else if (type === 'call.answered') {
    if (greeting?.publicUrl) {
      await cmd(ccid, 'gather_using_audio', {
        audio_url: greeting.publicUrl, minimum_digits:1, maximum_digits:1,
        valid_digits:'123', inter_digit_timeout_secs:10,
        client_state: enc({ mode:'inbound_ivr', step:'menu', callerPhone:caller }),
      });
    } else {
      await cmd(ccid, 'gather_using_speak', {
        payload:'Press 1 to hear broadcasts sent to your number. Press 2 to leave a message. Press 3 to record an announcement.',
        voice:'female', language:'en-US', minimum_digits:1, maximum_digits:1,
        valid_digits:'123', inter_digit_timeout_secs:10,
        client_state: enc({ mode:'inbound_ivr', step:'menu', callerPhone:caller }),
      });
    }

  } else if (type === 'call.gather.ended') {
    const digits = payload?.digits || '';
    console.log(`[IVR] digits="${digits}" step="${state.step}"`);

    if (state.step === 'menu') {
      if (digits === '1') {
        // Only include broadcasts where the caller was a recipient
        const callerNorm = normalizePhone(caller);
        const callerContact = DATA.contacts.find(ct => normalizePhone(ct.phone) === callerNorm);

        // STRICT: Only play broadcasts where this caller was actually called
        const callerBroadcastIds = new Set(
          DATA.callLog
            .filter(cl => cl.direction==='outbound' && normalizePhone(cl.number)===callerNorm)
            .map(cl => cl.broadcastId)
            .filter(Boolean)
        );

        // Build list: ONLY broadcasts this caller was a direct recipient of
        const eligibleBroadcasts = DATA.broadcasts.filter(b => callerBroadcastIds.has(b.id));
        const usedAudioIds = new Set(eligibleBroadcasts.map(b=>b.audioId).filter(Boolean));
        const list = DATA.audioLib.filter(a=>a.publicUrl && usedAudioIds.has(a.id)).reverse();
        console.log(`[IVR] Caller ${caller} (${callerContact?.name||'unknown'}): ${callerBroadcastIds.size} broadcasts received, ${list.length} audio files eligible`);
        if (!list.length) {
          await cmd(ccid,'speak',{payload:'No broadcasts available for your number. Goodbye.',voice:'female',language:'en-US',client_state:enc({mode:'inbound_ivr',step:'goodbye',callerPhone:caller})});
        } else {
          await cmd(ccid,'speak',{payload:`Playing broadcast: ${list[0].name}.`,voice:'female',language:'en-US',
            client_state:enc({mode:'inbound_ivr',step:'announce_broadcast',callerPhone:caller,broadcastIndex:0,totalBroadcasts:list.length})});
        }
      } else if (digits === '2') {
        if (line2?.publicUrl) {
          await cmd(ccid,'playback_start',{audio_url:line2.publicUrl,client_state:enc({mode:'inbound_ivr',step:'line2_playing',callerPhone:caller})});
        } else {
          await cmd(ccid,'speak',{payload:'Please record your message after the beep. Hang up when done.',voice:'female',language:'en-US',
            client_state:enc({mode:'inbound_ivr',step:'record_prompt',callerPhone:caller})});
        }
      } else if (digits === '3') {
        // Press 3 = leave an ANNOUNCEMENT (no PIN). It is saved for the admin to review in the app.
        const press3Audio = getAudio(DATA.ivrSettings.press3Id);
        if (press3Audio?.publicUrl) {
          await cmd(ccid,'playback_start',{audio_url:press3Audio.publicUrl,
            client_state:enc({mode:'inbound_ivr',step:'press3_playing',callerPhone:caller})});
        } else {
          await cmd(ccid,'speak',{payload:'Record your announcement after the beep. Take as long as you need, up to five minutes. Hang up when you are done.',
            voice:'female',language:'en-US',client_state:enc({mode:'inbound_ivr',step:'record_broadcast_prompt',callerPhone:caller})});
        }
      } else { await cmd(ccid,'hangup',{}); }

    } else if (state.step === 'pin_entry') {
      const pin = (digits||'').replace('#','');
      if (pin === DATA.ivrSettings.broadcastPin) {
        const press3Audio = getAudio(DATA.ivrSettings.press3Id);
        if(press3Audio?.publicUrl){
          await cmd(ccid,'playback_start',{audio_url:press3Audio.publicUrl,
            client_state:enc({mode:'inbound_ivr',step:'press3_playing',callerPhone:caller})});
        } else {
          await cmd(ccid,'speak',{payload:'PIN accepted. Record your message after the beep. Press pound when finished.',
            voice:'female',language:'en-US',client_state:enc({mode:'inbound_ivr',step:'record_broadcast_prompt',callerPhone:caller})});
        }
      } else {
        await cmd(ccid,'gather_using_speak',{payload:'Incorrect PIN. Try again.',voice:'female',language:'en-US',
          minimum_digits:4,maximum_digits:8,inter_digit_timeout_secs:15,
          client_state:enc({mode:'inbound_ivr',step:'pin_entry',callerPhone:caller})});
      }

    } else if (state.step === 'ann_review_choice') {
      const d = (digits||'').replace('#','');
      if (d === '3') {
        await cmd(ccid,'playback_start',{audio_url:state.recordingUrl,client_state:enc({...state,step:'ann_review_menu'})});
      } else if (d === '2') {
        // discard this take; the caller records a new one
        const i = DATA.voicemails.findIndex(v => v.id === state.vmId);
        if (i >= 0) {
          const old = DATA.voicemails[i];
          old.discarded = true;
          if (old.audioId) DATA.audioLib = DATA.audioLib.filter(a => a.id !== old.audioId);
          DATA.voicemails.splice(i,1);
          saveData();
          console.log(`[ANN] caller discarded take ${old.id}; re-recording`);
        }
        await cmd(ccid,'speak',{payload:`Okay. Record your ${state.kind==='voicemail'?'message':'announcement'} again after the beep.`,voice:'female',language:'en-US',
          client_state:enc({mode:'inbound_ivr',step:state.kind==='voicemail'?'record_prompt':'record_broadcast_prompt',callerPhone:caller})});
      } else {
        await cmd(ccid,'speak',{payload:`Your ${state.kind==='voicemail'?'message':'announcement'} is saved. Thank you. Goodbye.`,voice:'female',language:'en-US',
          client_state:enc({mode:'inbound_ivr',step:'record_saved',callerPhone:caller})});
      }

    } else if (state.step === 'broadcast_review') {
      const d = (digits||'').replace('#','');
      if (d === '1') {
        const audio = {id:uid(),name:'Inbound Broadcast '+new Date().toLocaleString('en-US',{timeZone:'America/New_York'}),publicUrl:state.recordingUrl,isBroadcast:true,date:new Date().toLocaleDateString()};
        DATA.audioLib.push(audio);saveData();
        await cmd(ccid,'speak',{payload:`Approved. Sending to all ${DATA.contacts.length} contacts. Thank you. Goodbye.`,
          voice:'female',language:'en-US',client_state:enc({mode:'inbound_ivr',step:'goodbye',callerPhone:caller})});
        setTimeout(()=>triggerBroadcast(audio,DATA.contacts).catch(console.error),2000);
      } else if (d === '2') {
        await cmd(ccid,'speak',{payload:'Record again after the beep.',voice:'female',language:'en-US',
          client_state:enc({mode:'inbound_ivr',step:'record_broadcast_prompt',callerPhone:caller})});
      } else { await cmd(ccid,'hangup',{}); }
    }

  } else if (type === 'call.speak.ended') {
    const step = state.step;
    if (step === 'announce_broadcast') {
      const callerNorm2=normalizePhone(caller);
      const callerBcastIds2=new Set(DATA.callLog.filter(cl=>cl.direction==='outbound'&&normalizePhone(cl.number)===callerNorm2).map(cl=>cl.broadcastId).filter(Boolean));
      const usedAudioIds2=new Set(DATA.broadcasts.filter(b=>callerBcastIds2.has(b.id)).map(b=>b.audioId).filter(Boolean));
      const list = DATA.audioLib.filter(a=>a.publicUrl&&usedAudioIds2.has(a.id)).reverse();
      const idx  = state.broadcastIndex||0;
      if (list[idx]?.publicUrl) {
        await cmd(ccid,'playback_start',{audio_url:list[idx].publicUrl,
          client_state:enc({mode:'inbound_ivr',step:'playing_broadcast',callerPhone:caller,broadcastIndex:idx,totalBroadcasts:list.length})});
      } else { await cmd(ccid,'hangup',{}); }
    } else if (step === 'record_prompt') {
      await startIvrRecording(ccid,'recording_voicemail',caller);
    } else if (step === 'ann_review_play') {
      await cmd(ccid,'playback_start',{audio_url:state.recordingUrl,
        client_state:enc({...state,step:'ann_review_menu'})});
    } else if (step === 'record_broadcast_prompt') {
      await startIvrRecording(ccid,'recording_announcement',caller);
    } else if (step === 'playback_before_review') {
      if (state.recordingUrl) {
        await cmd(ccid,'playback_start',{audio_url:state.recordingUrl,
          client_state:enc({...state,step:'reviewing_broadcast'})});
      }
    } else if (step === 'goodbye' || step === 'record_saved') {
      await cmd(ccid,'hangup',{});
    }

  } else if (type === 'call.playback.ended') {
    const step = state.step;
    if (step === 'line2_playing') {
      await cmd(ccid,'speak',{payload:'Please record your message after the beep. Hang up when done.',voice:'female',language:'en-US',
        client_state:enc({mode:'inbound_ivr',step:'record_prompt',callerPhone:caller})});
    } else if (step === 'press3_playing') {
      await startIvrRecording(ccid,'recording_announcement',caller);
    } else if (step === 'playing_broadcast') {
      const callerNorm3=normalizePhone(caller);
      const callerBcastIds3=new Set(DATA.callLog.filter(cl=>cl.direction==='outbound'&&normalizePhone(cl.number)===callerNorm3).map(cl=>cl.broadcastId).filter(Boolean));
      const usedAudioIds3=new Set(DATA.broadcasts.filter(b=>callerBcastIds3.has(b.id)).map(b=>b.audioId).filter(Boolean));
      const list = DATA.audioLib.filter(a=>a.publicUrl&&usedAudioIds3.has(a.id)).reverse();
      const next = (state.broadcastIndex||0)+1;
      if (next < list.length && list[next]?.publicUrl) {
        await cmd(ccid,'speak',{payload:`Next: ${list[next].name}.`,voice:'female',language:'en-US',
          client_state:enc({mode:'inbound_ivr',step:'announce_broadcast',callerPhone:caller,broadcastIndex:next,totalBroadcasts:list.length})});
      } else {
        await cmd(ccid,'speak',{payload:'That was the last broadcast. Goodbye.',voice:'female',language:'en-US',
          client_state:enc({mode:'inbound_ivr',step:'goodbye',callerPhone:caller})});
      }
    } else if (step === 'ann_review_menu') {
      await cmd(ccid,'gather_using_speak',{
        payload:`Press 1 to approve and save your ${state.kind==='voicemail'?'message':'announcement'}. Press 2 to record it again. Press 3 to replay it.`,
        voice:'female',language:'en-US',minimum_digits:1,maximum_digits:1,
        valid_digits:'123',inter_digit_timeout_secs:10,timeout_millis:10000,
        client_state:enc({...state,step:'ann_review_choice'}),
      });
    } else if (step === 'reviewing_broadcast') {
      await cmd(ccid,'gather_using_speak',{
        payload:'Press 1 to approve and send to everyone. Press 2 to record again.',
        voice:'female',language:'en-US',minimum_digits:1,maximum_digits:1,
        valid_digits:'12',inter_digit_timeout_secs:15,
        client_state:enc({mode:'inbound_ivr',step:'broadcast_review',callerPhone:caller,recordingUrl:state.recordingUrl}),
      });
    }

  } else if (type === 'call.recording.saved') {
    const url = payload?.recording_urls?.mp3 || payload?.public_recording_urls?.mp3 || '';
    console.log(`[IVR] Recording saved: ${url} step: ${state.step} started=${payload?.recording_started_at||'?'} ended=${payload?.recording_ended_at||'?'}`);
    // A call can produce 2 recordings of the same caller (one begins earlier and also captures our own
    // greeting).  Collect everything that arrives for this call within ~1.5 s and keep ONLY the one that
    // started last = the clean recording that begins after the beep.
    if (state.step === 'recording_voicemail' || state.step === 'recording_announcement') {
      const key = ccid;
      const startedAt = Date.parse(payload?.recording_started_at || '') || Date.now();
      let slot = RECORDING_BUFFER.get(key);
      if (!slot) {
        slot = { items: [] };
        RECORDING_BUFFER.set(key, slot);
        slot.timer = setTimeout(() => {
          RECORDING_BUFFER.delete(key);
          slot.items.sort((a, b) => b.startedAt - a.startedAt);
          const keep = slot.items[0];
          if (slot.items.length > 1) console.log(`[IVR] ${slot.items.length} recordings for one call — keeping only the latest-starting one`);
          handleInbound('call.recording.saved.final', keep.payload, ccid, keep.state).catch(e => console.error('Recording handler error:', e.message));
        }, 1500);
      }
      slot.items.push({ startedAt, payload, state });
    }
  } else if (type === 'call.recording.saved.final') {
    const url = payload?.recording_urls?.mp3 || payload?.public_recording_urls?.mp3 || '';
    // Second safety net: the same caller's recording that ENDS at the same moment as one we already saved
    // (within 8 s) is the same conversation recorded twice -> keep only the one that started later.
    const recStart = Date.parse(payload?.recording_started_at || '') || Date.now();
    const recEnd   = Date.parse(payload?.recording_ended_at   || '') || Date.now();
    const twin = DATA.voicemails.find(v => v.from === caller && v.recEnd && Math.abs(v.recEnd - recEnd) < 8000);
    if (twin) {
      if (twin.recStart >= recStart) { console.log(`[IVR] duplicate recording from ${caller} ignored (an equal/later-starting copy is already saved)`); return; }
      console.log(`[IVR] replacing earlier-starting duplicate ${twin.id} from ${caller}`);
      twin.discarded = true;
      if (twin.audioId) DATA.audioLib = DATA.audioLib.filter(a => a.id !== twin.audioId);
      DATA.voicemails = DATA.voicemails.filter(v => v.id !== twin.id);
    }
    const _recMeta = { recStart, recEnd, ccid };
    if (state.step === 'recording_voicemail') {
      const vm0 = {id:uid(),from:caller,name:matchName(caller),recordingUrl:url,date:new Date().toISOString(),..._recMeta};
      DATA.voicemails.push(vm0);
      saveData();
      notifyAdmin(voicemailAlertText('voicemail',caller,matchName(caller))).catch(()=>{});
      emailVoicemail(vm0);
      await cmd(ccid,'speak',{payload:'Your message was recorded. Here it is.',voice:'female',language:'en-US',
        client_state:enc({mode:'inbound_ivr',step:'ann_review_play',callerPhone:caller,vmId:vm0.id,recordingUrl:url,kind:'voicemail'})});
    } else if (state.step === 'recording_announcement') {
      const vm = {id:uid(),kind:'announcement',from:caller,name:matchName(caller),recordingUrl:url,date:new Date().toISOString(),..._recMeta};
      DATA.voicemails.push(vm);
      saveData();
      notifyAdmin(voicemailAlertText('announcement',caller,vm.name)).catch(()=>{});
      emailVoicemail(vm);
      saveRecordingAsAudio(vm).catch(e=>console.error('[ANN] copy failed:',e.message)); // keep our own copy (Telnyx links expire)
      // Let the caller review: play it back, then offer keep / re-record / listen again
      await cmd(ccid,'speak',{payload:'Your announcement was recorded. Here it is.',voice:'female',language:'en-US',
        client_state:enc({mode:'inbound_ivr',step:'ann_review_play',callerPhone:caller,vmId:vm.id,recordingUrl:url,kind:'announcement'})});
    } else if (state.step === 'recording_broadcast') {
      await cmd(ccid,'speak',{payload:'Recording complete. Here is your message.',voice:'female',language:'en-US',
        client_state:enc({mode:'inbound_ivr',step:'playback_before_review',callerPhone:caller,recordingUrl:url})});
    }

  } else if (type === 'call.hangup') {
    console.log(`[IVR] Call ended from ${caller}`);
    const s = payload?.start_time ? new Date(payload.start_time) : null;
    const e = payload?.end_time   ? new Date(payload.end_time)   : null;
    const dur = (s&&e) ? Math.round((e-s)/1000) : (state.callStart ? Math.round((Date.now()-state.callStart)/1000) : 0);
    DATA.callLog.push({id:uid(),direction:'inbound',number:caller,name:matchName(caller),startTime:s?s.getTime():Date.now(),duration:dur,status:'completed'});
  }
}

async function handleOutbound(type, payload, ccid, state) {
  const { audioUrl, contactName, phone, broadcastId, rsvp } = state;

  if (type === 'call.answered') {
    console.log(`[OUT] Answered: ${contactName} rsvp=${!!rsvp}`);
    if (audioUrl) {
      await cmd(ccid,'playback_start',{audio_url:audioUrl,client_state:enc(state)});
    } else {
      await cmd(ccid,'speak',{payload:'Hello, this is a message from Family Ring.',voice:'female',language:'en-US',client_state:enc(state)});
    }

  } else if (type === 'call.playback.ended' || type === 'call.speak.ended') {
    // If RSVP options exist, gather response after audio plays
    if (rsvp && rsvp.options && rsvp.options.length > 0 && state.step !== 'rsvp_done') {
      const prompt = rsvp.options.map((o,i) => `Press ${o.key} ${o.label}`).join('. ');
      const validDigits = rsvp.options.map(o=>o.key).join('');
      await cmd(ccid, 'gather_using_speak', {
        payload: prompt,
        voice: 'female', language: 'en-US',
        minimum_digits: 1, maximum_digits: 1,
        valid_digits: validDigits,
        inter_digit_timeout_secs: 10,
        client_state: enc({...state, step:'rsvp_waiting'}),
      });
    } else {
      await cmd(ccid,'hangup',{});
    }

  } else if (type === 'call.gather.ended' && state.step === 'rsvp_waiting') {
    const digit = payload?.digits || '';
    const option = rsvp?.options?.find(o => o.key === digit);
    console.log(`[RSVP] ${contactName} pressed ${digit} = ${option?.label || 'unknown'}`);
    // Save the response
    if (broadcastId) {
      const br = DATA.broadcasts.find(b => b.id === broadcastId);
      if (br) {
        if (!br.rsvpResponses) br.rsvpResponses = [];
        br.rsvpResponses.push({
          contactName, phone, digit,
          label: option?.label || digit,
          time: new Date().toISOString(),
        });
        saveData();
      }
    }
    // Thank them and hang up
    const thanks = option?.thanks || 'Thank you. Goodbye.';
    await cmd(ccid, 'speak', {
      payload: thanks, voice:'female', language:'en-US',
      client_state: enc({...state, step:'rsvp_done'}),
    });

  } else if (type === 'call.hangup') {
    const cause = payload?.hangup_cause||'unknown';
    const s = payload?.start_time?new Date(payload.start_time):null;
    const e = payload?.end_time?new Date(payload.end_time):null;
    const dur = (s&&e)?Math.round((e-s)/1000):0;
    let status='failed';
    if (['normal_clearing','originator_cancel'].includes(cause)) status=dur>0?'answered':'no_answer';
    else if (cause==='user_busy') status='busy';
    else if (['no_answer','timeout','call_rejected'].includes(cause)) status='no_answer';
    console.log(`[OUT] Hangup ${contactName} — ${status} ${dur}s`);
    DATA.callLog.push({id:uid(),direction:'outbound',number:phone,name:contactName,broadcastId,duration:dur,status,startTime:Date.now(),endTime:Date.now()});
    if (broadcastId) {
      const br=DATA.broadcasts.find(b=>b.id===broadcastId);
      if (br && br.status === 'running') {
        // Auto-complete when every contact has a hangup recorded
        const stats = computeBroadcastStats(br);
        if (stats.answered + stats.missed >= br.totalContacts) {
          br.status='completed';
          br.endTime=new Date().toISOString();
        }
      }
    }
    saveData();
  }
}

app.post('/ivr/incoming', async (req,res) => {
  process.stdout.write(`\n>>>>> WEBHOOK HIT AT ${new Date().toISOString()} <<<<<\n`);
  res.sendStatus(200);
  const event   = req.body?.data || req.body;
  if (!event) return;
  const type    = event.event_type || event.type;
  const payload = event.payload || event;
  const ccid    = payload?.call_control_id;
  const state   = dec(payload?.client_state);
  const dir     = payload?.direction;
  console.log(`[EVT] ${type} | dir=${dir||'?'} | mode=${state.mode||'out'} | step=${state.step||'-'}`);
  if (!ccid) { console.log('Missing ccid, body:', JSON.stringify(req.body).slice(0,200)); return; }
  try {
    if (state.mode==='live_alert') await handleLiveAlertCall(type,ccid,state);
    else if (dir==='incoming'||state.mode==='inbound_ivr') await handleInbound(type,payload,ccid,state);
    else await handleOutbound(type,payload,ccid,state);
  } catch(e) { console.error('Handler error:',e.message,e.stack?.slice(0,300)); }
});


// ---- Admin alerts: text the admin when a caller leaves a voicemail / announcement ----
function adminPhones() {
  const raw = (DATA.ivrSettings.adminPhone || process.env.ADMIN_PHONE || '');
  return String(raw).split(/[,;\n]/).map(x => x.trim()).filter(Boolean).map(normalizePhone).filter(Boolean);
}
async function notifyAdmin(text) {
  const phones = adminPhones();
  if (!phones.length) { console.log('[ADMIN] no admin phone set — skipping alert'); return {sent:0}; }
  let sent = 0;
  for (const to of phones) {
    try {
      const r = await fetch('https://api.telnyx.com/v2/messages', {
        method:'POST',
        headers:{'Authorization':`Bearer ${TELNYX_API_KEY}`,'Content-Type':'application/json'},
        body: JSON.stringify({from:TELNYX_FROM,to,text}),
      });
      if (r.ok) { sent++; console.log(`[ADMIN] alert sent to ${to}`); }
      else console.error(`[ADMIN] alert to ${to} failed: ${(await r.text()).slice(0,150)}`);
    } catch(e) { console.error('[ADMIN] alert error:', e.message); }
  }
  return {sent};
}
function voicemailAlertText(kind, caller, name) {
  const who = name && name !== caller ? `${name} (${caller})` : (caller || 'unknown caller');
  const label = kind === 'announcement' ? '📢 New announcement recorded (option 3)' : '📞 New voicemail (option 2)';
  return `FamilyRing: ${label} from ${who}. Open the app → IVR → Voicemails to listen.` + (SERVER_URL ? ` ${SERVER_URL}/app` : '');
}

// ---- Admin e-mail (with the recording attached) via Resend's web API (SMTP is often blocked on cloud hosts) ----
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const RESEND_API_URL = process.env.RESEND_API_URL || 'https://api.resend.com/emails';
const RESEND_FROM    = process.env.RESEND_FROM || 'FamilyRing <onboarding@resend.dev>';
function adminEmails() {
  const raw = DATA.ivrSettings.adminEmail || process.env.ADMIN_EMAIL || '';
  return String(raw).split(/[,;\s]+/).map(x => x.trim()).filter(x => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x));
}
async function fetchRecordingBuffer(vm) {
  const local = vm.audioId && getAudio(vm.audioId)?.data;
  if (local) return Buffer.from(String(local).split(',')[1] || '', 'base64');
  if (!vm.recordingUrl) return null;
  const r = await fetch(vm.recordingUrl, { headers: vm.recordingUrl.includes('api.telnyx.com') ? {'Authorization': `Bearer ${TELNYX_API_KEY}`} : {} });
  if (!r.ok) throw new Error('recording download HTTP ' + r.status);
  return Buffer.from(await r.arrayBuffer());
}
async function sendAdminEmail(subject, text, attachment) {
  const to = adminEmails();
  if (!to.length) return { sent: 0, reason: 'no admin email set' };
  if (!RESEND_API_KEY) { console.log('[ADMIN] e-mail skipped: RESEND_API_KEY not set'); return { sent: 0, reason: 'RESEND_API_KEY not set on the server' }; }
  const body = { from: RESEND_FROM, to, subject, text };
  if (attachment) body.attachments = [{ filename: attachment.filename, content: attachment.buf.toString('base64') }];
  try {
    const r = await fetch(RESEND_API_URL, { method:'POST', headers:{'Authorization':`Bearer ${RESEND_API_KEY}`,'Content-Type':'application/json'}, body: JSON.stringify(body) });
    if (r.ok) { console.log(`[ADMIN] e-mail sent to ${to.join(', ')}${attachment?' (with recording)':''}`); return { sent: to.length }; }
    const t = (await r.text()).slice(0, 200); console.error('[ADMIN] e-mail failed:', t); return { sent: 0, reason: t };
  } catch (e) { console.error('[ADMIN] e-mail error:', e.message); return { sent: 0, reason: e.message }; }
}
async function emailVoicemail(vm) {
  try {
    const kind = vm.kind === 'announcement' ? 'announcement' : 'voicemail';
    const who = vm.name && vm.name !== vm.from ? `${vm.name} (${vm.from})` : (vm.from || 'unknown caller');
    const when = new Date(vm.date).toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' });
    let attachment = null;
    try {
      const buf = await fetchRecordingBuffer(vm);
      if (buf && buf.length) attachment = { filename: `${kind}-${(vm.name || vm.from || 'caller').replace(/[^\w.-]+/g,'_')}-${vm.date.slice(0,10)}.mp3`, buf };
    } catch (e) { console.error('[ADMIN] could not attach recording:', e.message); }
    const subject = `${kind === 'announcement' ? '📢 New announcement' : '📞 New voicemail'} from ${who}`;
    const text = `${kind === 'announcement' ? 'An announcement (option 3)' : 'A voicemail (option 2)'} was recorded by ${who} on ${when} (New York time).\n` +
      (attachment ? 'The recording is attached to this e-mail.\n' : 'The recording could not be attached — open the app to listen.\n') +
      (SERVER_URL ? `\nOpen FamilyRing: ${SERVER_URL}/app\n` : '');
    await sendAdminEmail(subject, text, attachment);
  } catch (e) { console.error('[ADMIN] emailVoicemail error:', e.message); }
}

// Send one SMS text to a list of contacts (used by the SMS endpoint and scheduled sends)
async function sendSmsToContacts(contacts, message) {
  console.log(`💬 SMS broadcast to ${contacts.length} contacts`);
  let sent = 0, failed = 0;
  for (let i = 0; i < contacts.length; i++) {
    const c = contacts[i];
    if (!c.phone) continue;
    if (i > 0) await sleep(500);
    const phone = normalizePhone(c.phone);
    try {
      const r = await fetch('https://api.telnyx.com/v2/messages', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${TELNYX_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: TELNYX_FROM, to: phone, text: message }),
      });
      if (r.ok) { sent++; console.log(`  ✅ SMS ${i+1}/${contacts.length} ${c.name} (${phone})`); }
      else { const t = await r.text(); console.error(`  ❌ SMS ${c.name}: ${t.slice(0,150)}`); failed++; }
    } catch(e) { console.error(`  ❌ SMS ${c.name}: ${e.message}`); failed++; }
  }
  console.log(`💬 SMS done — sent: ${sent}, failed: ${failed}`);
  return { sent, failed };
}

async function triggerBroadcast(audio, contacts, rsvp=null, existingId=null) {
  if (!contacts.length) return;
  console.log(`\n📢 BROADCAST "${audio.name}" → ${contacts.length} contacts`);
  // Mark audio as broadcast so IVR can play it back
  const audioEntry = DATA.audioLib.find(a=>a.id===audio.id);
  if(audioEntry && !audioEntry.isBroadcast){ audioEntry.isBroadcast=true; saveData(); }

  // Reuse existing record if API handler already created one, otherwise create new
  let rec = existingId ? DATA.broadcasts.find(b=>b.id===existingId) : null;
  if (!rec) {
    rec={id:uid(),audioName:audio.name,audioId:audio.id,startTime:new Date().toISOString(),
      totalContacts:contacts.length,answered:0,missed:0,attempted:0,failedToStart:0,status:'running',
      rsvpOptions:rsvp?.options||null, rsvpResponses:[]};
    DATA.broadcasts.push(rec);
  } else {
    // Ensure new fields exist on reused record
    if(typeof rec.attempted !== 'number') rec.attempted = 0;
    if(typeof rec.failedToStart !== 'number') rec.failedToStart = 0;
  }
  for (let i=0;i<contacts.length;i++) {
    // Check if cancelled
    if (rec.status === 'cancelled') {
      console.log(`📢 Broadcast ${rec.id} cancelled at contact ${i+1}/${contacts.length}`);
      break;
    }
    const c=contacts[i];
    if (!c.phone) continue;
    if (i>0) {
      const cpm = DATA.ivrSettings.callsPerMinute || 12;
      const delayMs = Math.round(60000 / cpm);
      await sleep(delayMs);
      if (rec.status === 'cancelled') { console.log(`📢 Broadcast ${rec.id} stopped before contact ${i+1}/${contacts.length}`); break; }
    }
    const phone=normalizePhone(c.phone);
    try {
      const r=await fetch('https://api.telnyx.com/v2/calls',{
        method:'POST',
        headers:{'Authorization':`Bearer ${TELNYX_API_KEY}`,'Content-Type':'application/json'},
        body:JSON.stringify({connection_id:TELNYX_CONN_ID,to:phone,from:TELNYX_FROM,
          webhook_url:`${SERVER_URL}/ivr/incoming`,webhook_url_method:'POST',
          client_state:enc({broadcastId:rec.id,contactName:c.name||'',phone,audioUrl:audio.publicUrl||'',rsvp:rsvp||null}),
          timeout_secs:30}),
      });
      rec.attempted = (rec.attempted||0) + 1;
      if (r.ok) {
        console.log(`  ✅ ${i+1}/${contacts.length} ${c.name} (${phone})`);
      } else {
        const t=await r.text();
        console.error(`  ❌ ${c.name}: ${t.slice(0,150)}`);
        rec.failedToStart = (rec.failedToStart||0) + 1;
      }
    } catch(e) {
      console.error(`  ❌ ${c.name}: ${e.message}`);
      rec.attempted = (rec.attempted||0) + 1;
      rec.failedToStart = (rec.failedToStart||0) + 1;
    }
    // Save every few calls so progress survives a restart
    if ((i+1) % 5 === 0) saveData();
  }
  // Final save once loop is done
  saveData();
  console.log(`📢 All ${rec.attempted}/${contacts.length} calls initiated for "${rec.audioName||rec.id}"`);
}

function startScheduler() {
  // Task reminder checker
  setInterval(async()=>{
    const now=Date.now();
    if(!DATA.tasks)DATA.tasks=[];
    const pendingTasks=DATA.tasks.filter(t=>t.status==='pending'&&t.nextSendAt&&t.nextSendAt<=now);
    for(const task of pendingTasks){
      // ── COUNTDOWN MODE ────────────────────────────────────────────────
      if(task.mode==='countdown'){
        // Calculate days remaining in Eastern Time
        const etNow = new Date(new Date().toLocaleString('en-US',{timeZone:'America/New_York'}));
        const etTodayStr = etNow.getFullYear()+'-'+String(etNow.getMonth()+1).padStart(2,'0')+'-'+String(etNow.getDate()).padStart(2,'0');
        const todayMid = new Date(etTodayStr+'T00:00:00Z').getTime();
        const targetMid = new Date(task.targetDate+'T00:00:00Z').getTime();
        const daysLeft = Math.round((targetMid - todayMid)/86400000);

        let textToSend;
        let isFinalSend = false;
        if(daysLeft < 0){
          task.status='completed';
          task.completedAt=new Date().toISOString();
          saveData();
          console.log(`📋 Countdown task completed (past target): ${task.eventLabel}`);
          continue;
        } else if(daysLeft === 0){
          textToSend = (task.finalMessage||'Today is {label}!').replace(/\{label\}/g, task.eventLabel);
          isFinalSend = true;
        } else {
          textToSend = (task.messageTemplate||'{n} days left to {label}')
            .replace(/\{n\}/g, daysLeft)
            .replace(/\{label\}/g, task.eventLabel);
        }

        const recipients = taskRecipients(task);
        console.log(`📋 Sending countdown "${task.eventLabel}" to ${recipients.length} recipient(s): "${textToSend}"`);
        let sent = 0, failed = 0;
        for(let i=0; i<recipients.length; i++){
          const rcp = recipients[i];
          if(i>0) await sleep(400); // throttle
          try{
            const r=await fetch('https://api.telnyx.com/v2/messages',{
              method:'POST',
              headers:{'Authorization':`Bearer ${TELNYX_API_KEY}`,'Content-Type':'application/json'},
              body:JSON.stringify({from:TELNYX_FROM,to:rcp.phone,text:textToSend}),
            });
            if(r.ok){ sent++; console.log(`  ✅ ${i+1}/${recipients.length} → ${rcp.name} (${rcp.phone})`); }
            else { const t=await r.text(); failed++; console.error(`  ❌ ${rcp.name}: ${t.slice(0,200)}`); }
          }catch(e){ failed++; console.error(`  ❌ ${rcp.name}: ${e.message}`); }
        }

        if(sent > 0){
          task.sentCount=(task.sentCount||0)+1;
          task.lastSentAt=now;
          if(isFinalSend){
            task.status='completed';
            task.completedAt=new Date().toISOString();
            console.log(`📋 Final countdown sent for "${task.eventLabel}" (cycle ${task.sentCount}, ${sent} sent, ${failed} failed)`);
          } else {
            const [sh,sm] = (task.sendTime||'09:00').split(':').map(Number);
            task.nextSendAt = nextSendAtEastern(sh, sm);
            console.log(`📋 Countdown cycle ${task.sentCount} done (${sent} sent, ${failed} failed). Next: ${new Date(task.nextSendAt).toISOString()}`);
          }
          saveData();
        } else {
          // All sends failed — retry in 10 minutes instead of waiting until tomorrow
          task.nextSendAt = now + 10*60*1000;
          saveData();
          console.error(`📋 All ${recipients.length} sends failed; retrying in 10 minutes`);
        }
        continue;
      }

      // ── REGULAR/RECURRING MODE ────────────────────────────────────────
      // Check weekday restriction
      if(task.weekDays && task.weekDays.length){
        const dayNow=new Date().getDay();
        if(!task.weekDays.includes(dayNow)){
          const [h,m]=(task.sendTime||'09:00').split(':').map(Number);
          for(let d=1;d<=7;d++){
            const candidate=new Date();
            candidate.setDate(candidate.getDate()+d);
            candidate.setHours(h,m,0,0);
            if(task.weekDays.includes(candidate.getDay())){
              task.nextSendAt=candidate.getTime();
              saveData();
              break;
            }
          }
          continue;
        }
      }
      // Check max repeats
      if(task.maxRepeats && (task.sentCount||0)>=task.maxRepeats){
        task.status='expired';
        saveData();
        console.log(`📋 Task expired (max ${task.maxRepeats} repeats) for ${task.name}`);
        continue;
      }
      console.log(`📋 Sending reminder to ${task.name}: "${task.message.slice(0,50)}"`);
      try{
        const r=await fetch('https://api.telnyx.com/v2/messages',{
          method:'POST',
          headers:{'Authorization':`Bearer ${TELNYX_API_KEY}`,'Content-Type':'application/json'},
          body:JSON.stringify({from:TELNYX_FROM,to:task.phone,text:task.message}),
        });
        if(r.ok){
          task.sentCount=(task.sentCount||0)+1;
          task.lastSentAt=now;
          if(task.weekDays && task.weekDays.length && task.sendTime){
            const [h,m]=task.sendTime.split(':').map(Number);
            for(let d=1;d<=7;d++){
              const candidate=new Date();
              candidate.setDate(candidate.getDate()+d);
              candidate.setHours(h,m,0,0);
              if(task.weekDays.includes(candidate.getDay())){
                task.nextSendAt=candidate.getTime();
                break;
              }
            }
          } else {
            task.nextSendAt=now+task.intervalMs;
          }
          saveData();
          console.log(`  ✅ Reminder sent (${task.sentCount}x) to ${task.name}`);
        } else {
          console.error(`  ❌ Reminder failed for ${task.name}:`, (await r.text()).slice(0,100));
        }
      }catch(e){ console.error(`  ❌ Task error: ${e.message}`); }
    }
  }, 30000); // check every 30 seconds

  setInterval(async()=>{
    const now=new Date();
    const due=DATA.scheduled.filter(s=>s.status==='pending'&&new Date(s.scheduledFor)<=now);
    for (const s of due) {
      // never blast late: if the server was down and this is >30 min overdue, skip it
      const lateMin=(now-new Date(s.scheduledFor))/60000;
      if (lateMin>30) { s.status='missed'; s.note=`Skipped: ${Math.round(lateMin)} min overdue (server was offline)`; saveData(); console.error(`⏰ MISSED: ${s.name} (${Math.round(lateMin)} min late)`); continue; }
      s.status='fired'; s.firedAt=new Date().toISOString();
      saveData();                                   // mark first so a restart can't fire it twice
      console.log(`⏰ Firing: ${s.name} [${s.bcastType||'voice'}]`);
      // recipients: only the people chosen for this schedule (never "everyone" by accident)
      const contacts=DATA.contacts.filter(c=>(s.recipientIds||[]).includes(c.id));
      if (!contacts.length) { s.status='missed'; s.note='No matching contacts on server'; saveData(); console.error(`⏰ No contacts for scheduled ${s.id}`); continue; }
      const type=s.bcastType||'voice';
      if (s.callsPerMinute) DATA.ivrSettings.callsPerMinute=parseInt(s.callsPerMinute)||12;
      if ((type==='sms'||type==='both') && s.smsText) sendSmsToContacts(contacts,s.smsText).catch(console.error);
      if (type==='voice'||type==='both') {
        const audio=getAudio(s.audioId);
        if (audio) triggerBroadcast(audio,contacts).catch(console.error);
        else { s.note='Audio not found on server'; saveData(); console.error(`⏰ Missing audio for scheduled ${s.id}`); }
      }
    }
  },30000);
  console.log('⏰ Scheduler running (every 30s)');
}


// ── APP STATE SYNC (so phone + PC share the same data) ──────────────────
// The web app keeps its data in the browser. These endpoints mirror each
// storage key to the server so every device sees the same contacts, audio
// library, groups, schedules, history, etc.
const STATE_DIR = path.join(DATA_DIR, 'state');
const STATE_KEY_RE = /^[a-z0-9_]{1,60}$/i;
const STATE_META = {};   // key -> updatedAt (ms)
try {
  for (const f of fs.readdirSync(STATE_DIR)) {
    if (f.endsWith('.json')) STATE_META[f.slice(0,-5)] = fs.statSync(path.join(STATE_DIR,f)).mtimeMs;
  }
} catch(e) {}

app.get('/api/state/meta', (req,res) => res.json(STATE_META));

app.get('/api/state', (req,res) => {
  const out = {};
  for (const k of Object.keys(STATE_META)) {
    try { out[k] = { v: fs.readFileSync(path.join(STATE_DIR,k+'.json'),'utf8'), t: STATE_META[k] }; } catch(e) {}
  }
  res.json(out);
});

app.put('/api/state/:key', (req,res) => {
  const k = req.params.key;
  if (!STATE_KEY_RE.test(k)) return res.status(400).json({error:'bad key'});
  if (typeof req.body?.v !== 'string') return res.status(400).json({error:'v (string) required'});
  const file = path.join(STATE_DIR, k+'.json');
  try {
    fs.writeFileSync(file+'.tmp', req.body.v);
    fs.renameSync(file+'.tmp', file);
    STATE_META[k] = Date.now();
    res.json({ok:true, t:STATE_META[k]});
  } catch(e) { res.status(500).json({error:e.message}); }
});

// PWA Manifest
app.get('/manifest.json', (req, res) => {
  res.json({
    name: 'FamilyRing',
    short_name: 'FamilyRing',
    description: 'Family broadcast calling system',
    start_url: '/app',
    scope: '/',
    display: 'standalone',
    background_color: '#f6f1eb',
    theme_color: '#2a2420',
    orientation: 'portrait',
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
    ]
  });
});

// Generate a simple PNG icon programmatically
function generateIconPng(size) {
  // Minimal valid PNG with FamilyRing colors (dark background, phone emoji area)
  // We'll serve a simple colored square PNG
  const { createCanvas } = (() => { try { return require('canvas'); } catch(e) { return null; } })() || {};
  return null; // fallback to SVG-based approach below
}

app.use(express.static(path.join(__dirname,'public'),{index:false,maxAge:'1d',
  setHeaders:(res,f)=>{ if(f.endsWith('index.html')) res.setHeader('Cache-Control','no-store'); }}));
app.get('/icon-:size.png', (req, res) => {
  const size = parseInt(req.params.size) || 192;
  // Serve an SVG as PNG fallback (browsers accept this for PWA icons)
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
    <rect width="${size}" height="${size}" rx="${size*0.2}" fill="#2a2420"/>
    <text x="50%" y="55%" font-size="${size*0.55}" text-anchor="middle" dominant-baseline="middle" font-family="Arial">📞</text>
    <text x="50%" y="83%" font-size="${size*0.14}" text-anchor="middle" fill="#d4853a" font-family="Arial" font-weight="bold">FamilyRing</text>
  </svg>`;
  res.setHeader('Content-Type', 'image/svg+xml');
  res.send(svg);
});

// Service worker for offline support
app.get('/sw.js', (req, res) => {
  res.type('application/javascript');
  res.send(`
self.addEventListener('fetch', e => {
  e.respondWith(fetch(e.request).catch(() => caches.match(e.request)));
});
self.addEventListener('install', e => self.skipWaiting());
self.addEventListener('activate', e => clients.claim());
  `);
});

// Serve the FamilyRing web app
let APP_HTML = null;
app.get('/app', (req, res) => {
  const f = path.join(__dirname,'public','index.html');
  if (fs.existsSync(f)) {  // file on disk always wins (survives restarts)
    res.setHeader('Cache-Control','no-store');
    return res.sendFile(f);
  }
  if (APP_HTML) {
    res.type('text/html');
    res.send(APP_HTML);
  } else {
    res.type('text/html');
    res.send('<h2>App not uploaded yet. POST the HTML to /api/app/upload</h2><p>Or visit <a href="/">server status</a></p>');
  }
});

// Upload the app HTML (call this once after deploying)
app.post('/api/app/upload', (req, res) => {
  const { html } = req.body;
  if (!html) return res.status(400).json({ error: 'html required' });
  APP_HTML = html;
  console.log(`✅ App HTML uploaded (${Math.round(html.length/1024)}KB)`);
  res.json({ ok: true, url: SERVER_URL + '/app', size: Math.round(html.length/1024) + 'KB' });
});

app.get('/',(req,res)=>res.json({status:'✅ FamilyRing Server',contacts:DATA.contacts.length,audio:DATA.audioLib.length,
  broadcasts:DATA.broadcasts.length,voicemails:DATA.voicemails.length,
  scheduled:DATA.scheduled.filter(s=>s.status==='pending').length,
  greeting:DATA.ivrSettings.greetingId?'✅':'❌ not uploaded',pin:DATA.ivrSettings.broadcastPin?'✅':'❌',
  webhook:`${SERVER_URL}/ivr/incoming`,
  smsWebhook:`${SERVER_URL}/ivr/sms`,
  inboundSms:DATA.inboundSms.length,
  app:`${SERVER_URL}/app`}));

app.post('/api/sync/contacts',(req,res)=>{
  if(!Array.isArray(req.body.contacts))return res.status(400).json({error:'array required'});
  DATA.contacts=req.body.contacts;saveData();console.log(`✅ ${DATA.contacts.length} contacts`);res.json({ok:true,count:DATA.contacts.length});});

app.post('/api/sync/ivr',(req,res)=>{
  const{broadcastPin,enabled,greetingId,line2Id}=req.body;
  if(broadcastPin!==undefined)DATA.ivrSettings.broadcastPin=broadcastPin;
  if(enabled!==undefined)DATA.ivrSettings.enabled=enabled;
  if(req.body.callsPerMinute!==undefined)DATA.ivrSettings.callsPerMinute=parseInt(req.body.callsPerMinute)||12;
  if(req.body.press3Id!==undefined)DATA.ivrSettings.press3Id=req.body.press3Id;
  if(greetingId!==undefined)DATA.ivrSettings.greetingId=greetingId;
  if(line2Id!==undefined)DATA.ivrSettings.line2Id=line2Id;
  if(req.body.adminPhone!==undefined)DATA.ivrSettings.adminPhone=String(req.body.adminPhone||'').slice(0,200);
  if(req.body.liveAlertPhone!==undefined)DATA.ivrSettings.liveAlertPhone=String(req.body.liveAlertPhone||'').slice(0,200);
  if(['sms','call','both'].includes(req.body.liveAlertMethod))DATA.ivrSettings.liveAlertMethod=req.body.liveAlertMethod;
  if(req.body.adminEmail!==undefined)DATA.ivrSettings.adminEmail=String(req.body.adminEmail||'').slice(0,300);
  saveData();res.json({ok:true});});

app.get('/api/admin-notify',(req,res)=>res.json({adminPhone:DATA.ivrSettings.adminPhone||process.env.ADMIN_PHONE||'',active:adminPhones().length>0,adminEmail:DATA.ivrSettings.adminEmail||process.env.ADMIN_EMAIL||'',liveAlertPhone:DATA.ivrSettings.liveAlertPhone||process.env.LIVE_ALERT_PHONE||'',liveActive:liveAlertPhones().length>0,liveAlertMethod:liveAlertMethod(),emailActive:adminEmails().length>0&&!!RESEND_API_KEY,emailKeySet:!!RESEND_API_KEY}));
app.post('/api/admin-notify/test',async(req,res)=>{
  const out={sms:null,email:null};
  if(adminPhones().length){const r=await notifyAdmin('FamilyRing: test alert ✅ — you will be texted like this when someone leaves a voicemail or announcement.');out.sms=r.sent>0?'sent':'failed';}
  if(liveAlertPhones().length){await liveAlert('recording_voicemail','+10000000000',true);out.live=liveAlertMethod()==='sms'?'text sent':(liveAlertMethod()==='call'?'calling you':'text + call');}
  if(adminEmails().length){const r=await sendAdminEmail('FamilyRing test e-mail ✅','This is a test. Real alerts will arrive like this, with the recording attached.',null);out.email=r.sent>0?'sent':('failed: '+(r.reason||''));}
  if(!out.sms&&!out.email&&!out.live)return res.status(400).json({error:'Save a phone number or e-mail first'});
  res.json({ok:true,...out});});

app.post('/api/audio/upload',(req,res)=>{
  const{name,data,type,isBroadcast,isGreeting,isLine2}=req.body;
  if(!name||!data)return res.status(400).json({error:'name+data required'});
  const id=uid();
  const entry={id,name,data,type:type||'audio/mpeg',isBroadcast:!!isBroadcast,isGreeting:!!isGreeting,isLine2:!!isLine2,
    publicUrl:`${SERVER_URL}/api/audio/${id}`,date:new Date().toLocaleDateString()};
  DATA.audioLib.push(entry);
  if(isGreeting){DATA.ivrSettings.greetingId=id;console.log(`✅ Greeting: "${name}"`);}
  if(isLine2){DATA.ivrSettings.line2Id=id;console.log(`✅ Line2: "${name}"`);}
  if(req.body.isPress3){DATA.ivrSettings.press3Id=id;console.log(`✅ Press3: "${name}"`);}
  saveData();
  console.log(`✅ Audio: "${name}" (${Math.round(data.length/1024)}KB)`);
  res.json({ok:true,id,publicUrl:entry.publicUrl});});

app.get('/api/audio/:id',(req,res)=>{
  const a=DATA.audioLib.find(x=>x.id===req.params.id);
  if(!a?.data)return res.status(404).send('Not found');
  const b64=a.data.includes(',')? a.data.split(',')[1]:a.data;
  res.setHeader('Content-Type',a.type||'audio/mpeg');
  res.setHeader('Cache-Control','public,max-age=3600');
  res.send(Buffer.from(b64,'base64'));});

app.post('/api/broadcast',async(req,res)=>{
  const{audioId,contactIds,rsvp,callsPerMinute}=req.body;
  if(callsPerMinute)DATA.ivrSettings.callsPerMinute=parseInt(callsPerMinute)||12;
  const audio=DATA.audioLib.find(a=>a.id===audioId);
  if(!audio)return res.status(404).json({error:'Audio not found'});
  const contacts=contactIds?.length?DATA.contacts.filter(c=>contactIds.includes(c.id)):DATA.contacts;
  if(!contacts.length)return res.status(400).json({error:'No contacts'});
  // Create broadcast record immediately so we can return the ID
  const bcastId=uid();
  const rec={id:bcastId,audioName:audio.name,audioId:audio.id,startTime:new Date().toISOString(),
    totalContacts:contacts.length,answered:0,missed:0,status:'running',
    rsvpOptions:rsvp?.options||null,rsvpResponses:[]};
  DATA.broadcasts.push(rec);
  res.json({ok:true,contacts:contacts.length,audio:audio.name,broadcastId:bcastId});
  triggerBroadcast(audio,contacts,rsvp||null,bcastId).catch(console.error);});

// Inbound SMS webhook (Telnyx sends here when someone texts your number)
app.post('/ivr/sms', (req, res) => {
  res.sendStatus(200);
  const payload = req.body?.data?.payload || req.body?.payload || req.body;
  const from    = payload?.from?.phone_number || payload?.from || '';
  const to      = payload?.to?.[0]?.phone_number || payload?.to || '';
  const text    = payload?.text || payload?.body || '';
  if (!from || !text) return;
  const name    = matchName(from);
  console.log(`📩 Inbound SMS from ${name||from}: "${text.slice(0,80)}"`);
  DATA.inboundSms.push({
    id: uid(), from, to, name, text,
    date: new Date().toISOString(),
    read: false,
  });
  // Check if this reply completes any pending tasks
  const fromNorm = normalizePhone(from);
  const pendingTask = DATA.tasks.find(t =>
    t.status==='pending' && normalizePhone(t.phone)===fromNorm &&
    text.toLowerCase().trim().includes((t.doneKeyword||'done').toLowerCase())
  );
  if(pendingTask){
    pendingTask.status='completed';
    pendingTask.completedAt=Date.now();
    pendingTask.completedReply=text;
    console.log(`✅ Task completed by ${name}: "${pendingTask.message.slice(0,40)}"`);
    // Send confirmation
    fetch('https://api.telnyx.com/v2/messages',{
      method:'POST',
      headers:{'Authorization':`Bearer ${TELNYX_API_KEY}`,'Content-Type':'application/json'},
      body:JSON.stringify({from:TELNYX_FROM,to:from,text:'✅ Got it! Task marked as done. Thank you.'}),
    }).catch(()=>{});
  }
  saveData();
});

// Proxy voicemail audio (Telnyx URLs require auth)
app.post('/api/voicemails/:id/to-audio', async (req,res) => {
  const vm = DATA.voicemails.find(v=>v.id===req.params.id);
  if(!vm) return res.status(404).json({error:'Recording not found'});
  try {
    const a = await saveRecordingAsAudio(vm);
    if(!a) return res.status(404).json({error:'No recording available'});
    res.json({ok:true,id:a.id,name:a.name,type:a.type,publicUrl:a.publicUrl});
  } catch(e) { res.status(502).json({error:'Could not fetch the recording: '+e.message}); }
});
app.get('/api/voicemails/:id/audio', async (req,res) => {
  const vm = DATA.voicemails.find(v=>v.id===req.params.id);
  const own = vm?.audioId ? getAudio(vm.audioId) : null;
  if(own?.data){            // our durable copy
    const b64=own.data.includes(',')?own.data.split(',')[1]:own.data;
    res.setHeader('Content-Type',own.type||'audio/mpeg');
    return res.send(Buffer.from(b64,'base64'));
  }
  if(!vm||!vm.recordingUrl) return res.status(404).send('Not found');
  try {
    const r = await fetch(vm.recordingUrl, {
      headers: vm.recordingUrl.includes('api.telnyx.com')
        ? {'Authorization': `Bearer ${TELNYX_API_KEY}`}
        : {}
    });
    if(!r.ok) return res.status(404).send('Audio not available');
    res.setHeader('Content-Type', r.headers.get('content-type')||'audio/mpeg');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    const buf = await r.arrayBuffer();
    res.send(Buffer.from(buf));
  } catch(e) {
    res.status(500).send('Error: '+e.message);
  }
});

// Get inbound SMS
app.get('/api/sms/inbox', (req,res) => res.json([...DATA.inboundSms].reverse()));

// Mark SMS as read
app.post('/api/sms/inbox/:id/read', (req,res) => {
  const m = DATA.inboundSms.find(s=>s.id===req.params.id);
  if(m) m.read = true;
  res.json({ok:true});
});

// Delete SMS
app.delete('/api/sms/inbox/:id', (req,res) => {
  DATA.inboundSms = DATA.inboundSms.filter(s=>s.id!==req.params.id);
  saveData();
  res.json({ok:true});
});

// SMS broadcast
app.post('/api/sms', async (req,res) => {
  const { message, contactIds } = req.body;
  if (!message) return res.status(400).json({ error: 'message required' });
  const contacts = contactIds?.length
    ? DATA.contacts.filter(c => contactIds.includes(c.id))
    : DATA.contacts;
  if (!contacts.length) return res.status(400).json({ error: 'No contacts' });

  res.json({ ok: true, sent: contacts.length, message: message.slice(0,50)+'…' });

  sendSmsToContacts(contacts, message).catch(console.error);
});

// Task Reminders
app.get('/api/tasks',(req,res)=>res.json([...DATA.tasks].reverse()));

app.post('/api/tasks',(req,res)=>{
  const{contactId,phone,name,message,doneKeyword,intervalMs,firstSendAt,weekDays,sendTime,maxRepeats,
        mode,targetDate,eventLabel,messageTemplate,finalMessage,recipients}=req.body;

  const isCountdown = mode==='countdown';

  // Validate per mode
  if(isCountdown){
    if(!targetDate)return res.status(400).json({error:'targetDate required for countdown'});
    if(!eventLabel)return res.status(400).json({error:'eventLabel required for countdown'});
    // For countdown, accept either a recipients array OR legacy single phone field
    const recList = Array.isArray(recipients) && recipients.length
      ? recipients
      : (phone ? [{phone, name: name||phone, contactId: contactId||null}] : []);
    if(!recList.length) return res.status(400).json({error:'At least one recipient required'});
    // Normalize phones
    var normalizedRecipients = recList
      .filter(r => r && r.phone)
      .map(r => ({phone: normalizePhone(r.phone), name: r.name||r.phone, contactId: r.contactId||null}));
    if(!normalizedRecipients.length) return res.status(400).json({error:'At least one valid phone required'});
  } else {
    if(!phone)return res.status(400).json({error:'phone required'});
    if(!message||!intervalMs)return res.status(400).json({error:'message and intervalMs required'});
  }

  // Calculate first nextSendAt
  let firstNext = firstSendAt ? new Date(firstSendAt).getTime() : Date.now();

  if(isCountdown){
    // Countdown: first send right now (within next scheduler tick), then daily at sendTime ET
    firstNext = Date.now();
  } else if(weekDays && weekDays.length && sendTime) {
    const [h,m] = (sendTime||'09:00').split(':').map(Number);
    const now = new Date();
    for(let d=0; d<=7; d++){
      const candidate = new Date(now);
      candidate.setDate(candidate.getDate()+d);
      candidate.setHours(h,m,0,0);
      if(weekDays.includes(candidate.getDay()) && candidate.getTime()>Date.now()){
        firstNext = candidate.getTime();
        break;
      }
    }
  }

  const task={
    id:uid(),
    // Legacy single-recipient fields (kept populated to first recipient for backward compat in UI lists)
    contactId: isCountdown ? (normalizedRecipients[0].contactId||null) : (contactId||null),
    phone:     isCountdown ? normalizedRecipients[0].phone           : normalizePhone(phone),
    name:      isCountdown ? (normalizedRecipients[0].name||phone)   : (name||phone),
    // Recipients list (countdown only — null for legacy recurring tasks)
    recipients: isCountdown ? normalizedRecipients : null,
    message: message||'', doneKeyword:doneKeyword||'done',
    intervalMs: isCountdown ? 86400000 : (parseInt(intervalMs)||86400000),
    sentCount:0, nextSendAt: firstNext,
    weekDays: weekDays||null, sendTime: sendTime||'09:00',
    maxRepeats: isCountdown ? null : (maxRepeats||null),
    mode: isCountdown ? 'countdown' : 'recurring',
    targetDate: isCountdown ? targetDate : null,
    eventLabel: isCountdown ? eventLabel : null,
    messageTemplate: isCountdown ? (messageTemplate||'{n} days left to {label}') : null,
    finalMessage: isCountdown ? (finalMessage||'Today is {label}!') : null,
    status:'pending', createdAt:new Date().toISOString(),
    completedAt:null, completedReply:null, lastSentAt:null,
  };
  DATA.tasks.push(task);
  saveData();
  if(isCountdown){
    console.log(`📋 Countdown task created: "${eventLabel}" on ${targetDate}, ${normalizedRecipients.length} recipients, sends at ${task.sendTime} ET`);
  } else {
    console.log(`📋 Task created for ${name}: "${message.slice(0,50)}" every ${intervalMs/60000}min`);
  }
  res.json({ok:true,id:task.id,recipientCount: isCountdown ? normalizedRecipients.length : 1});
});

// Edit an existing task (currently supports countdown tasks).
// All fields are optional in the body; only those provided are updated.
app.put('/api/tasks/:id',(req,res)=>{
  const task = DATA.tasks.find(t => t.id === req.params.id);
  if(!task) return res.status(404).json({error:'Task not found'});
  if(task.status !== 'pending') return res.status(400).json({error:'Only pending tasks can be edited'});

  const {targetDate, eventLabel, messageTemplate, finalMessage, sendTime, recipients,
         message, doneKeyword, intervalMs, maxRepeats} = req.body;

  if(task.mode === 'countdown'){
    if(targetDate!==undefined){
      if(!targetDate) return res.status(400).json({error:'targetDate cannot be empty'});
      task.targetDate = targetDate;
    }
    if(eventLabel!==undefined){
      if(!eventLabel.trim()) return res.status(400).json({error:'eventLabel cannot be empty'});
      task.eventLabel = eventLabel.trim();
    }
    if(messageTemplate!==undefined) task.messageTemplate = messageTemplate || '{n} days left to {label}';
    if(finalMessage!==undefined)    task.finalMessage    = finalMessage    || 'Today is {label}!';
    if(sendTime!==undefined)        task.sendTime        = sendTime        || '09:00';
    if(Array.isArray(recipients)){
      const norm = recipients
        .filter(r => r && r.phone)
        .map(r => ({phone: normalizePhone(r.phone), name: r.name||r.phone, contactId: r.contactId||null}));
      if(!norm.length) return res.status(400).json({error:'At least one valid recipient required'});
      task.recipients = norm;
      // Keep legacy single-recipient fields pointing at first for UI display
      task.phone = norm[0].phone;
      task.name = norm[0].name;
      task.contactId = norm[0].contactId;
    }
  } else {
    // Recurring task edits
    if(message!==undefined && message.trim()) task.message = message;
    if(doneKeyword!==undefined && doneKeyword.trim()) task.doneKeyword = doneKeyword.trim();
    if(intervalMs!==undefined) task.intervalMs = parseInt(intervalMs) || task.intervalMs;
    if(maxRepeats!==undefined) task.maxRepeats = maxRepeats;
    if(sendTime!==undefined)   task.sendTime   = sendTime || task.sendTime;
  }

  task.updatedAt = new Date().toISOString();
  saveData();
  console.log(`📋 Task ${task.id} updated (${task.mode})`);
  res.json({ok:true, task});
});

app.delete('/api/tasks/:id',(req,res)=>{
  const t=DATA.tasks.find(x=>x.id===req.params.id);
  if(!t)return res.status(404).json({error:'Not found'});
  t.status='cancelled';
  saveData();
  res.json({ok:true});
});

app.post('/api/schedule',(req,res)=>{
  const{audioId,recipientIds,scheduledFor,name,bcastType,smsText,callsPerMinute,repeatIndex,repeatTotal}=req.body;
  const type=bcastType||'voice';
  if(!scheduledFor||isNaN(new Date(scheduledFor)))return res.status(400).json({error:'valid scheduledFor required'});
  if(!Array.isArray(recipientIds)||!recipientIds.length)return res.status(400).json({error:'recipientIds required'});
  let audio=null;
  if(type==='voice'||type==='both'){
    if(!audioId)return res.status(400).json({error:'audioId required'});
    audio=DATA.audioLib.find(a=>a.id===audioId);
    if(!audio)return res.status(404).json({error:'Audio not found'});
  }
  if((type==='sms'||type==='both')&&!(smsText||'').trim())return res.status(400).json({error:'smsText required'});
  const entry={id:uid(),audioId:audioId||null,recipientIds,scheduledFor:new Date(scheduledFor).toISOString(),
    name:name||audio?.name||'SMS',bcastType:type,smsText:smsText||'',callsPerMinute:callsPerMinute||null,
    repeatIndex:repeatIndex||1,repeatTotal:repeatTotal||1,status:'pending',created:new Date().toISOString()};
  DATA.scheduled.push(entry);
  saveData();
  console.log(`⏰ Scheduled: "${entry.name}" [${type}] for ${entry.scheduledFor} → ${recipientIds.length} contacts`);
  res.json({ok:true,id:entry.id});});

app.put('/api/schedule/:id',(req,res)=>{
  const s=DATA.scheduled.find(x=>x.id===req.params.id);
  if(!s)return res.status(404).json({error:'Not found'});
  if(s.status!=='pending')return res.status(400).json({error:'Already '+s.status});
  const{scheduledFor,smsText}=req.body;
  if(scheduledFor){ if(isNaN(new Date(scheduledFor)))return res.status(400).json({error:'bad date'}); s.scheduledFor=new Date(scheduledFor).toISOString(); }
  if(smsText!==undefined)s.smsText=smsText;
  saveData();res.json({ok:true});});

app.delete('/api/schedule/:id',(req,res)=>{
  const s=DATA.scheduled.find(x=>x.id===req.params.id);
  if(!s)return res.status(404).json({error:'Not found'});
  s.status='cancelled';saveData();res.json({ok:true});});

app.get('/api/scheduled',(req,res)=>res.json(DATA.scheduled));
app.get('/api/voicemails',(req,res)=>res.json(DATA.voicemails));
app.delete('/api/voicemails/:id',(req,res)=>{DATA.voicemails=DATA.voicemails.filter(v=>v.id!==req.params.id);saveData();res.json({ok:true});});
app.get('/api/calllog',(req,res)=>res.json(DATA.callLog.slice(-200).reverse()));
app.get('/api/broadcasts/:id/calllog',(req,res)=>{
  const br = DATA.broadcasts.find(b => b.id === req.params.id);
  let calls = DATA.callLog.filter(c => c.broadcastId === req.params.id && c.direction === 'outbound');
  // Orphan recovery: if no direct matches, try the sibling broadcast (see computeBroadcastStats)
  if (!calls.length && br) {
    const myStart = br.startTime ? new Date(br.startTime).getTime() : null;
    if (myStart) {
      const sibling = DATA.broadcasts.find(b =>
        b.id !== br.id &&
        b.audioName === br.audioName &&
        b.startTime &&
        Math.abs(new Date(b.startTime).getTime() - myStart) <= 60000
      );
      if (sibling) {
        calls = DATA.callLog.filter(c => c.broadcastId === sibling.id && c.direction === 'outbound');
      }
    }
  }
  res.json(calls.reverse());
});
app.get('/api/broadcasts',(req,res)=>res.json([...DATA.broadcasts].reverse().map(enrichBroadcast)));
// Cancel a running broadcast
app.post('/api/broadcasts/:id/cancel',(req,res)=>{
  const br=DATA.broadcasts.find(b=>b.id===req.params.id);
  if(!br)return res.status(404).json({error:'Not found'});
  if(br.status!=='running')return res.status(400).json({error:'Broadcast is not running'});
  br.status='cancelled';
  br.cancelledAt=new Date().toISOString();
  saveData();
  console.log(`🛑 Broadcast ${br.id} cancelled (${br.answered} answered, ${br.missed} missed so far)`);
  res.json({ok:true,answered:br.answered,missed:br.missed});
});

// Delete a broadcast record (and optionally its associated call log entries).
// Use ?withCalls=1 to also delete the call records tied to this broadcast.
app.delete('/api/broadcasts/:id',(req,res)=>{
  const id = req.params.id;
  const before = DATA.broadcasts.length;
  DATA.broadcasts = DATA.broadcasts.filter(b => b.id !== id);
  const removed = before - DATA.broadcasts.length;
  let callsRemoved = 0;
  if(req.query.withCalls === '1'){
    const beforeC = DATA.callLog.length;
    DATA.callLog = DATA.callLog.filter(c => c.broadcastId !== id);
    callsRemoved = beforeC - DATA.callLog.length;
  }
  saveData();
  console.log(`🗑 Broadcast ${id} deleted (${removed} record, ${callsRemoved} call log entries)`);
  res.json({ok:true, removed, callsRemoved});
});

app.get('/api/broadcasts/:id/rsvp',(req,res)=>{
  const br=DATA.broadcasts.find(b=>b.id===req.params.id);
  if(!br)return res.status(404).json({error:'Not found'});
  res.json({broadcastId:br.id,audioName:br.audioName,rsvpOptions:br.rsvpOptions||[],responses:br.rsvpResponses||[],totalContacts:br.totalContacts,answered:br.answered});
});
// Mark audio as available for IVR broadcast playback
app.post('/api/audio/:id/mark-broadcast',(req,res)=>{
  const a=DATA.audioLib.find(x=>x.id===req.params.id);
  if(!a)return res.status(404).json({error:'Not found'});
  a.isBroadcast=true;saveData();
  res.json({ok:true,name:a.name});
});

app.get('/api/data',(req,res)=>res.json({contacts:DATA.contacts.length,
  audioLib:DATA.audioLib.map(a=>({id:a.id,name:a.name,publicUrl:a.publicUrl,isBroadcast:a.isBroadcast,isGreeting:a.isGreeting,isLine2:a.isLine2})),
  ivrSettings:{...DATA.ivrSettings,broadcastPin:'****'},broadcasts:DATA.broadcasts,voicemails:DATA.voicemails,scheduled:DATA.scheduled}));

const PORT=process.env.PORT||3000;
app.listen(PORT,()=>{
  console.log(`\n🚀 FamilyRing Server v4 on port ${PORT}`);
  console.log(`📞 Webhook: ${SERVER_URL}/ivr/incoming`);
  console.log(`🔑 API Key: ${TELNYX_API_KEY?'✅':'❌ MISSING'}`);
  console.log(`📱 From: ${TELNYX_FROM||'❌ MISSING'}`);
  console.log(`🔗 Conn ID: ${TELNYX_CONN_ID?'✅':'❌ MISSING'}`);
  console.log('🧩 Build: duplicate-recording fix v2 (2026-12-23)');
  console.log(`🔐 PIN: ${DATA.ivrSettings.broadcastPin?'****':'NOT SET'}`);
  startScheduler();
});
