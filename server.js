import express from "express";
import cors from "cors";
import { BOT_SYSTEM_PROMPT } from "./bot-prompt.js";

const app = express();
app.use(cors());
app.use(express.json());

// ═══════════════════════════════════════════════════════════
//  CONFIGURATION
// ═══════════════════════════════════════════════════════════

const PORT = process.env.PORT || 3000;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || "";
const INSTAGRAM_ACCESS_TOKEN = process.env.INSTAGRAM_ACCESS_TOKEN || "";
const INSTAGRAM_VERIFY_TOKEN = process.env.INSTAGRAM_VERIFY_TOKEN || "profitgift2026";
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || "-5383669717";
const META_APP_ID = process.env.META_APP_ID || "228364487581508";
const META_APP_SECRET = process.env.META_APP_SECRET || "";
const RAILWAY_URL = process.env.RAILWAY_URL || `http://localhost:${PORT}`;

// ═══════════════════════════════════════════════════════════
//  CONSTANTS & ANTI-DUPLICATE STATE
// ═══════════════════════════════════════════════════════════

const SERVER_START_TIME = Date.now();
const ECHO_GRACE_PERIOD = 60000;
const MESSAGE_BATCH_DELAY = 5000;
const MESSAGE_ID_TTL = 600000;
const SEND_DEDUP_TTL = 30000;
const HUMAN_TAKEOVER_TTL = 2 * 60 * 60 * 1000;
const SHARE_RESPONSE_COOLDOWN = 60000;
const CONVERSATION_TTL = 24 * 60 * 60 * 1000;
const MAX_CONVERSATION_MESSAGES = 40;
const FOLLOWUP_DELAY_1 = 40 * 60 * 1000;

const BOT_IDS = new Set();
const processedMessageIds = new Set();
const recentSentMessages = new Map();
const sendErrors = [];
const botSentMessageIds = new Set();
const botSentTexts = new Map();
const lastBotSendTime = new Map();
const messageQueues = new Map();
const conversations = new Map();
const humanTakeover = new Map();
const lastShareResponse = new Map();
const followupTimers = new Map();
const GOOGLE_SHEET_WEBHOOK = process.env.GOOGLE_SHEET_WEBHOOK || "";

// ═══════════════════════════════════════════════════════════
//  CONVERSATION LOG (persistent analytics)
// ═══════════════════════════════════════════════════════════

const conversationLog = [];
const MAX_LOG_ENTRIES = 5000;

// ═══════════════════════════════════════════════════════════
//  HEALTH CHECK
// ═══════════════════════════════════════════════════════════

app.get("/", (_req, res) => {
  res.json({
    status: "ok",
    bot: "Profit Gift Instagram Bot",
    uptime: Math.round((Date.now() - SERVER_START_TIME) / 1000) + "s",
    instagram: INSTAGRAM_ACCESS_TOKEN ? "configured" : "NOT SET",
    claude: ANTHROPIC_API_KEY ? "configured" : "NOT SET",
  });
});

// ═══════════════════════════════════════════════════════════
//  TELEGRAM NOTIFICATIONS
// ═══════════════════════════════════════════════════════════

async function sendTelegramNotification(text) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;
  try {
    await fetch(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: TELEGRAM_CHAT_ID,
          text,
          parse_mode: "HTML",
        }),
      }
    );
  } catch (err) {
    console.error("[Telegram] Notification failed:", err.message);
  }
}

// ═══════════════════════════════════════════════════════════
//  CONVERSATION LOGGING & ANALYTICS
// ═══════════════════════════════════════════════════════════

function logConversation(entry) {
  const logEntry = {
    timestamp: new Date().toISOString(),
    ...entry,
  };
  conversationLog.push(logEntry);
  while (conversationLog.length > MAX_LOG_ENTRIES) {
    conversationLog.shift();
  }

  if (GOOGLE_SHEET_WEBHOOK) {
    fetch(GOOGLE_SHEET_WEBHOOK, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(logEntry),
    }).catch((err) => console.error("[Sheets] Log failed:", err.message));
  }
}

// ═══════════════════════════════════════════════════════════
//  FETCH BOT'S OWN INSTAGRAM ID
// ═══════════════════════════════════════════════════════════

async function fetchBotId() {
  if (!INSTAGRAM_ACCESS_TOKEN) return;
  try {
    const res = await fetch(
      `https://graph.instagram.com/v26.0/me?fields=id,username&access_token=${INSTAGRAM_ACCESS_TOKEN}`
    );
    const data = await res.json();
    if (data.id) {
      BOT_IDS.add(data.id);
      console.log(`[Bot] Instagram ID: ${data.id} (@${data.username || "?"})`);
    }
  } catch (err) {
    console.error("[Bot] Failed to fetch bot ID:", err.message);
  }
}

// ═══════════════════════════════════════════════════════════
//  GET INSTAGRAM USER PROFILE
// ═══════════════════════════════════════════════════════════

const profileCache = new Map();

async function getInstagramProfile(userId) {
  if (profileCache.has(userId)) return profileCache.get(userId);
  try {
    const res = await fetch(
      `https://graph.instagram.com/v26.0/${userId}?fields=name,username&access_token=${INSTAGRAM_ACCESS_TOKEN}`
    );
    const data = await res.json();
    const profile = { name: data.name || "", username: data.username || "" };
    profileCache.set(userId, profile);
    return profile;
  } catch (err) {
    console.error(`[Profile] Failed for ${userId}:`, err.message);
    return { name: "", username: "" };
  }
}

// ═══════════════════════════════════════════════════════════
//  SANITIZE BOT RESPONSE
// ═══════════════════════════════════════════════════════════

function sanitizeBotResponse(text) {
  if (!text) return text;
  text = text.replace(/\*\*(.*?)\*\*/g, "$1");
  text = text.replace(/\*(.*?)\*/g, "$1");
  text = text.replace(/^#{1,6}\s+/gm, "");
  text = text.replace(/```[\s\S]*?```/g, "");
  text = text.replace(/`([^`]+)`/g, "$1");
  text = text.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
  text = text.replace(/^[-*]\s+/gm, "• ");
  text = text.replace(/\n{3,}/g, "\n\n");
  return text.trim();
}

// ═══════════════════════════════════════════════════════════
//  FOLLOW-UP REMINDERS
// ═══════════════════════════════════════════════════════════

function cancelFollowup(senderId) {
  const timer = followupTimers.get(senderId);
  if (timer) {
    clearTimeout(timer);
    followupTimers.delete(senderId);
    console.log(`[Followup] Cancelled for ${senderId}`);
  }
}

function scheduleFollowup(senderId, botResponse) {
  cancelFollowup(senderId);

  const alreadyHandedOff = /Передаю.*менеджер|менеджер надішле|менеджер зв'яжеться|підключу колег|уточнимо наявність|менеджер напише/i.test(botResponse);
  if (alreadyHandedOff) return;

  const askedForContact = /телефон|номер|ім'я.*залиш|залиш.*ім'я|де вам.*зручніше|Instagram.*Telegram.*Viber|залишити контакт/i.test(botResponse);
  const askedChoice = /який формат.*цікавить|для себе чи на подарунок|портативну чи стаціонарну|з якими валютами|на який.*бюджет|який варіант.*цікавить|кількості банкнот чи/i.test(botResponse);

  let followupText;
  if (askedForContact) {
    followupText = "Ви ще з нами? 😊\nГотові продовжити оформлення?";
  } else if (askedChoice) {
    followupText = "Ви ще з нами? 😊\nГотові продовжити вибір?";
  } else {
    followupText = "Ви ще з нами? 😊\nЩось підказати?";
  }

  const timer = setTimeout(async () => {
    followupTimers.delete(senderId);
    const takeoverTime = humanTakeover.get(senderId);
    if (takeoverTime && Date.now() - takeoverTime < HUMAN_TAKEOVER_TTL) return;

    console.log(`[Followup] Sending reminder to ${senderId}`);
    await sendInstagramMessage(senderId, followupText);
  }, FOLLOWUP_DELAY_1);

  followupTimers.set(senderId, timer);
}

// ═══════════════════════════════════════════════════════════
//  VOICE TRANSCRIPTION (OpenAI Whisper — optional)
// ═══════════════════════════════════════════════════════════

async function transcribeAudio(audioUrl) {
  const OPENAI_API_KEY = process.env.OPENAI_API_KEY || "";
  if (!OPENAI_API_KEY) {
    console.log("[Whisper] No OpenAI key for transcription");
    return null;
  }
  try {
    const audioRes = await fetch(audioUrl);
    if (!audioRes.ok) return null;
    const audioBuffer = Buffer.from(await audioRes.arrayBuffer());

    const formData = new FormData();
    formData.append("file", new Blob([audioBuffer], { type: "audio/mp4" }), "voice.m4a");
    formData.append("model", "whisper-1");
    formData.append("language", "uk");

    const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${OPENAI_API_KEY}` },
      body: formData,
    });
    const data = await res.json();
    return data.text || null;
  } catch (err) {
    console.error("[Whisper] Transcription failed:", err.message);
    return null;
  }
}

// ═══════════════════════════════════════════════════════════
//  IMAGE DOWNLOAD FOR VISION
// ═══════════════════════════════════════════════════════════

async function downloadImageAsBase64(imageUrl) {
  try {
    const res = await fetch(imageUrl);
    if (!res.ok) return null;
    const buffer = Buffer.from(await res.arrayBuffer());
    const contentType = res.headers.get("content-type") || "image/jpeg";
    const base64 = buffer.toString("base64");
    return `data:${contentType};base64,${base64}`;
  } catch (err) {
    console.error("[Image] Download failed:", err.message);
    return null;
  }
}

// ═══════════════════════════════════════════════════════════
//  CLAUDE API (Anthropic)
// ═══════════════════════════════════════════════════════════

async function callClaude(conversationMessages) {
  if (!ANTHROPIC_API_KEY) {
    return "Вибачте, технічна помилка. Зверніться до менеджера: +380933570808";
  }

  const messages = conversationMessages.map((msg) => {
    if (msg.role === "user" && msg.imageDataUrl) {
      const mediaType = msg.imageDataUrl.split(";")[0].split(":")[1] || "image/jpeg";
      const base64Data = msg.imageDataUrl.split(",")[1];
      return {
        role: "user",
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: mediaType, data: base64Data },
          },
          { type: "text", text: msg.content || "Клієнт надіслав зображення" },
        ],
      };
    }
    return { role: msg.role, content: msg.content };
  });

  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-haiku-4-5-20251001",
        max_tokens: 1024,
        system: BOT_SYSTEM_PROMPT + `\n\nПоточний час (Київ): ${new Date().toLocaleString("uk-UA", { timeZone: "Europe/Kyiv", weekday: "long", hour: "2-digit", minute: "2-digit" })}`,
        messages,
      }),
    });

    const data = await res.json();

    if (data.error) {
      console.error("[Claude] API error:", JSON.stringify(data.error));
      console.error("[Claude] HTTP status:", res.status);
      console.error("[Claude] API key prefix:", ANTHROPIC_API_KEY?.substring(0, 12) + "...");
      return "Вибачте, технічна помилка. Спробуйте написати ще раз або зателефонуйте: +380933570808 😊";
    }

    const text = data.content?.[0]?.text || "";
    return text;
  } catch (err) {
    console.error("[Claude] Request failed:", err.message);
    return "Вибачте, технічна помилка. Спробуйте написати ще раз або зателефонуйте: +380933570808 😊";
  }
}

// ═══════════════════════════════════════════════════════════
//  PROCESS MESSAGE (conversation memory + AI)
// ═══════════════════════════════════════════════════════════

async function processMessage(senderId, texts, images) {
  let conv = conversations.get(senderId);
  const now = Date.now();

  if (!conv || now - conv.lastActivity > CONVERSATION_TTL) {
    conv = { messages: [], lastActivity: now };
  }
  conv.lastActivity = now;

  const combinedText = texts.join("\n");
  const imageDataUrl = images.length > 0 ? images[0] : null;

  const userMessage = {
    role: "user",
    content: combinedText || "[Клієнт надіслав зображення]",
    imageDataUrl: imageDataUrl || undefined,
  };
  conv.messages.push(userMessage);

  while (conv.messages.length > MAX_CONVERSATION_MESSAGES) {
    conv.messages.shift();
  }

  // Keep image data only for the latest user message to save memory
  const claudeMessages = conv.messages.map((m, i) => {
    if (m.role === "user" && m.imageDataUrl && i < conv.messages.length - 1) {
      return { role: m.role, content: m.content };
    }
    return m;
  });

  console.log(`[AI] Calling Claude for ${senderId} (${claudeMessages.length} messages)`);

  const aiStartTime = Date.now();
  const response = await callClaude(claudeMessages);
  const responseTimeMs = Date.now() - aiStartTime;

  conv.messages.push({ role: "assistant", content: response });
  conversations.set(senderId, conv);

  logConversation({
    clientId: senderId,
    clientMessage: combinedText || "[зображення]",
    botResponse: response,
    responseTimeMs,
    messageCount: conv.messages.length,
    hasImage: !!imageDataUrl,
    handoff: /Передаю.*менеджер|менеджер надішле|менеджер зв'яжеться|підключу колег|уточнимо наявність/i.test(response),
    orderSignal: /оформлю|доставк|оплат|де вам.*зручніше|Instagram.*Telegram.*Viber|залишити контакт|номер телефону/i.test(response),
  });

  // Notify Telegram ONLY when handing off to Anastasia
  const botHandedOff = /Передаю.*менеджер|менеджер надішле|підключу колег|уточнимо наявність/i.test(response);

  if (botHandedOff || (combinedText && combinedText.match(/(\+?380|0)\d[\d\s\-]{7,}/))) {
    const profile = await getInstagramProfile(senderId);
    const nick = profile.username ? `@${profile.username}` : profile.name || senderId;
    const allClientMsgs = conv.messages.filter(m => m.role === "user").map(m => m.content);
    const wantsIndividual = allClientMsgs.some(m => /індивідуальн/i.test(m));
    const wantsDesign = allClientMsgs.some(m => /дизайн|розпис|з дизайном/i.test(m));
    const wantsClassic = allClientMsgs.some(m => /класичн|без розпис|звичайн/i.test(m));
    const wantsStationary = allClientMsgs.some(m => /стаціонарн/i.test(m));
    const wantsPortable = allClientMsgs.some(m => /портативн|h50|х50/i.test(m));

    let requestType;
    if (wantsIndividual) requestType = "індивідуальний дизайн";
    else if (wantsDesign) requestType = "готовий дизайн";
    else if (wantsClassic) requestType = "класичний лічильник";
    else if (wantsStationary) requestType = "стаціонарний";
    else if (wantsPortable) requestType = "портативна H50";
    else requestType = "";

    if (botHandedOff) {
      let emoji, type;
      if (wantsIndividual) { emoji = "🎨"; type = "ІНДИВІДУАЛЬНИЙ ДИЗАЙН"; }
      else if (wantsDesign) { emoji = "🖼"; type = "ГОТОВИЙ ДИЗАЙН"; }
      else if (wantsClassic) { emoji = "💰"; type = "КЛАСИЧНИЙ ЛІЧИЛЬНИК"; }
      else if (wantsStationary) { emoji = "📋"; type = "СТАЦІОНАРНИЙ — ПІДБІР МОДЕЛІ"; }
      else { emoji = "🔔"; type = "ПІДКЛЮЧИСЬ ДО КЛІЄНТА"; }

      const lastClientMsg = combinedText || "[зображення]";
      sendTelegramNotification(
        `${emoji} <b>${type}</b>\n\n👤 ${nick}\n💬 ${lastClientMsg}\n\n👉 Настю, підключись до клієнта в дірект profit_gift`
      );
    }

    const phoneMatch = combinedText && combinedText.match(/(\+?380|0)\d[\d\s\-]{7,}/);
    if (phoneMatch) {
      const clientName = combinedText.replace(phoneMatch[0], "").replace(/[,.\s]+/g, " ").trim();
      const phone = phoneMatch[0].replace(/[\s\-]/g, "");
      sendTelegramNotification(
        `📞 <b>НОВИЙ КОНТАКТ</b>\n\n👤 ${nick}${clientName ? " — " + clientName : ""}\n📱 ${phone}${requestType ? "\n🛒 Цікавить: " + requestType : ""}\n\n👉 Настю, зв'яжись з клієнтом`
      );
    }
  }

  scheduleFollowup(senderId, response);

  return response;
}

// ═══════════════════════════════════════════════════════════
//  SEND INSTAGRAM MESSAGE
// ═══════════════════════════════════════════════════════════

async function sendInstagramMessage(recipientId, text) {
  if (!INSTAGRAM_ACCESS_TOKEN) {
    console.error("[Instagram] No access token configured");
    return;
  }

  text = sanitizeBotResponse(text);

  // Anti-duplicate at SEND level
  const textKey = text.substring(0, 100);
  const lastSent = recentSentMessages.get(recipientId);
  if (lastSent && lastSent.text === textKey && Date.now() - lastSent.time < SEND_DEDUP_TTL) {
    console.log(`[Instagram] Duplicate send blocked for ${recipientId}`);
    return;
  }
  recentSentMessages.set(recipientId, { text: textKey, time: Date.now() });
  setTimeout(() => recentSentMessages.delete(recipientId), SEND_DEDUP_TTL);

  const MAX_LEN = 950;
  const chunks = [];

  if (text.length <= MAX_LEN) {
    chunks.push(text);
  } else {
    let remaining = text;
    while (remaining.length > 0) {
      if (remaining.length <= MAX_LEN) {
        chunks.push(remaining);
        break;
      }
      let splitAt = remaining.lastIndexOf("\n\n", MAX_LEN);
      if (splitAt < MAX_LEN * 0.3) splitAt = remaining.lastIndexOf("\n", MAX_LEN);
      if (splitAt < MAX_LEN * 0.3) splitAt = remaining.lastIndexOf(". ", MAX_LEN);
      if (splitAt < MAX_LEN * 0.3) splitAt = MAX_LEN;
      chunks.push(remaining.substring(0, splitAt + 1).trim());
      remaining = remaining.substring(splitAt + 1).trim();
    }
  }

  for (let i = 0; i < chunks.length; i++) {
    try {
      const res = await fetch(
        `https://graph.instagram.com/v26.0/me/messages?access_token=${INSTAGRAM_ACCESS_TOKEN}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            recipient: { id: recipientId },
            message: { text: chunks[i] },
          }),
        }
      );

      const data = await res.json();
      if (data.error) {
        console.error(`[Instagram] Send error (chunk ${i + 1}/${chunks.length}):`, data.error);
        sendErrors.push({ time: new Date().toISOString(), recipient: recipientId, error: data.error, chunk: chunks[i].substring(0, 100) });
        if (sendErrors.length > 50) sendErrors.shift();
      } else {
        console.log(`[Instagram] Message sent (chunk ${i + 1}/${chunks.length}) to ${recipientId}`);
        const sentMsgId = data.message_id;
        if (sentMsgId) {
          botSentMessageIds.add(sentMsgId);
          setTimeout(() => botSentMessageIds.delete(sentMsgId), 300000);
        }
        lastBotSendTime.set(recipientId, Date.now());
        setTimeout(() => lastBotSendTime.delete(recipientId), 60000);
        let sentList = botSentTexts.get(recipientId);
        if (!sentList) {
          sentList = [];
          botSentTexts.set(recipientId, sentList);
        }
        sentList.push({ text: chunks[i].trim().substring(0, 100), time: Date.now() });
        setTimeout(() => {
          const list = botSentTexts.get(recipientId);
          if (list) {
            const idx = list.findIndex((e) => e.text === chunks[i].trim().substring(0, 100));
            if (idx !== -1) list.splice(idx, 1);
            if (list.length === 0) botSentTexts.delete(recipientId);
          }
        }, 120000);
      }

      if (i < chunks.length - 1) {
        await new Promise((r) => setTimeout(r, 500));
      }
    } catch (err) {
      console.error("[Instagram] Send failed:", err.message);
      sendErrors.push({ time: new Date().toISOString(), recipient: recipientId, error: err.message, chunk: chunks[i]?.substring(0, 100) });
      if (sendErrors.length > 50) sendErrors.shift();
    }
  }
}

// ═══════════════════════════════════════════════════════════
//  INSTAGRAM OAuth (token exchange)
// ═══════════════════════════════════════════════════════════

app.get("/auth/instagram", (_req, res) => {
  const redirectUri = `${RAILWAY_URL}/auth/callback`;
  const scope =
    "instagram_business_basic,instagram_business_manage_messages,instagram_business_manage_comments";
  const url = `https://www.facebook.com/v26.0/dialog/oauth?client_id=${META_APP_ID}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=${scope}`;
  console.log("[Auth] Redirecting to Facebook Login...");
  res.redirect(url);
});

app.get("/auth/callback", async (req, res) => {
  const { code, error } = req.query;

  if (error || !code) {
    console.error("[Auth] Authorization denied:", error);
    return res.status(400).send("Авторизація скасована. Спробуйте ще раз.");
  }

  try {
    const redirectUri = `${RAILWAY_URL}/auth/callback`;

    const tokenRes = await fetch(
      `https://graph.facebook.com/v26.0/oauth/access_token?client_id=${META_APP_ID}&client_secret=${META_APP_SECRET}&redirect_uri=${encodeURIComponent(redirectUri)}&code=${code}`
    );
    const tokenData = await tokenRes.json();

    if (tokenData.error) {
      console.error("[Auth] Token exchange error:", tokenData.error);
      return res.status(400).send(`Помилка: ${tokenData.error.message}`);
    }

    const userToken = tokenData.access_token;

    // Long-lived token (60 days)
    const longRes = await fetch(
      `https://graph.facebook.com/v26.0/oauth/access_token?grant_type=fb_exchange_token&client_id=${META_APP_ID}&client_secret=${META_APP_SECRET}&fb_exchange_token=${userToken}`
    );
    const longData = await longRes.json();
    const longUserToken = longData.access_token || userToken;

    // Get Pages
    const pagesRes = await fetch(
      `https://graph.facebook.com/v26.0/me/accounts?access_token=${longUserToken}`
    );
    const pagesData = await pagesRes.json();

    const pagesList = (pagesData.data || [])
      .map((p) => `<li><b>${p.name}</b> (ID: ${p.id})<br><textarea style="width:100%;height:60px;font-size:11px">${p.access_token}</textarea></li>`)
      .join("");

    res.send(`
      <h1>Profit Gift Bot — Авторизація</h1>
      <p>Знайдено ${pagesData.data?.length || 0} сторінок:</p>
      <ul>${pagesList || "<li>Сторінок не знайдено</li>"}</ul>
      <hr>
      <p><b>Long-lived User Token:</b></p>
      <textarea style="width:100%;height:80px;font-size:11px">${longUserToken}</textarea>
      <p>Скопіюйте потрібний токен і встановіть як INSTAGRAM_ACCESS_TOKEN на Railway.</p>
    `);
  } catch (err) {
    console.error("[Auth] Fatal error:", err.message);
    res.status(500).send(`Серверна помилка: ${err.message}`);
  }
});

// ═══════════════════════════════════════════════════════════
//  WEBHOOK VERIFICATION (Meta challenge)
// ═══════════════════════════════════════════════════════════

app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === INSTAGRAM_VERIFY_TOKEN) {
    console.log("[Webhook] Verified successfully!");
    return res.status(200).send(challenge);
  }

  console.warn("[Webhook] Verification failed — token mismatch");
  return res.status(403).json({ error: "Forbidden" });
});

// ═══════════════════════════════════════════════════════════
//  WEBHOOK MESSAGE HANDLER
// ═══════════════════════════════════════════════════════════

app.post("/webhook", async (req, res) => {
  res.status(200).send("EVENT_RECEIVED");

  if (!ANTHROPIC_API_KEY || !INSTAGRAM_ACCESS_TOKEN) {
    console.warn("[Webhook] Skipping — missing ANTHROPIC_API_KEY or INSTAGRAM_ACCESS_TOKEN");
    return;
  }

  const body = req.body;
  console.log(`[Webhook] Incoming: object=${body.object}, entries=${(body.entry || []).length}`);
  if (body.object !== "instagram" && body.object !== "page") {
    console.log(`[Webhook] Ignored object type: ${body.object}`);
    return;
  }

  for (const entry of body.entry || []) {
    for (const event of entry.messaging || []) {
      if (event.read || event.delivery) continue;

      const eventSender = event.sender?.id;
      const eventText = event.message?.text || "";
      const eventTypes = event.message?.attachments?.map(a => a.type).join(",") || "none";
      const isEcho = event.message?.is_echo;
      const hasReferral = !!event.referral;
      console.log(`[Webhook] Event: sender=${eventSender} echo=${!!isEcho} text="${eventText.substring(0,50)}" attachments=${eventTypes} referral=${hasReferral}`);

      // ── Echo handling ──
      if (event.message?.is_echo) {
        if (Date.now() - SERVER_START_TIME < ECHO_GRACE_PERIOD) continue;

        const echoRecipient = event.recipient?.id;
        const echoText = (event.message?.text || "").trim().substring(0, 100);
        const echoMid = event.message?.mid;
        const echoAppId = event.message?.app_id?.toString();

        if (echoRecipient) {
          let isBotEcho = false;

          // Method 1: app_id matches our app
          if (echoAppId && echoAppId === META_APP_ID) {
            isBotEcho = true;
          }

          // Method 2: message ID matches a bot-sent message
          if (!isBotEcho && echoMid && botSentMessageIds.has(echoMid)) {
            botSentMessageIds.delete(echoMid);
            isBotEcho = true;
          }

          // Method 3: text matches a recently bot-sent text (first 100 chars, case-insensitive)
          if (!isBotEcho && echoText) {
            const sentList = botSentTexts.get(echoRecipient);
            const echoNorm = echoText.toLowerCase().replace(/\s+/g, " ");
            const matchIdx = sentList
              ? sentList.findIndex((e) => echoNorm === e.text.toLowerCase().replace(/\s+/g, " "))
              : -1;
            if (matchIdx !== -1) {
              sentList.splice(matchIdx, 1);
              if (sentList.length === 0) botSentTexts.delete(echoRecipient);
              isBotEcho = true;
            }
          }

          // Method 4: timing fallback — if bot sent to this recipient within last 60s, assume it's our echo
          if (!isBotEcho) {
            const lastSend = lastBotSendTime.get(echoRecipient);
            if (lastSend && Date.now() - lastSend < 60000) {
              isBotEcho = true;
              console.log(`[Echo] Timing fallback: bot sent to ${echoRecipient} ${Math.round((Date.now() - lastSend) / 1000)}s ago`);
            }
          }

          if (isBotEcho) {
            console.log(`[Echo] Bot echo for ${echoRecipient} (app_id=${echoAppId || "none"}, mid=${echoMid ? "match" : "no"})`);
          } else {
            console.log(`[Echo] ADMIN message for ${echoRecipient} (app_id=${echoAppId || "none"})`);
            if (echoText && echoText.toLowerCase().startsWith("/bot")) {
              humanTakeover.delete(echoRecipient);
              console.log(`[Takeover] Admin sent /bot — bot RESUMED for ${echoRecipient}`);
            } else {
              humanTakeover.set(echoRecipient, Date.now());
              cancelFollowup(echoRecipient);
              console.log(`[Takeover] Admin replied to ${echoRecipient}, bot paused for 2 hours`);
            }
          }
        }
        continue;
      }

      const senderId = event.sender?.id;
      if (!senderId) continue;

      // ── Message ID dedup ──
      const messageId = event.message?.mid;
      if (messageId) {
        if (processedMessageIds.has(messageId)) continue;
        processedMessageIds.add(messageId);
        setTimeout(() => processedMessageIds.delete(messageId), MESSAGE_ID_TTL);
      }

      if (event.recipient?.id) BOT_IDS.add(event.recipient.id);
      if (BOT_IDS.has(senderId)) continue;

      cancelFollowup(senderId);

      // ── Human takeover check ──
      const takeoverTime = humanTakeover.get(senderId);
      if (takeoverTime && Date.now() - takeoverTime < HUMAN_TAKEOVER_TTL) {
        console.log(`[Takeover] Bot paused for ${senderId} — admin handling`);
        logConversation({
          clientId: senderId,
          clientMessage: event.message?.text || "[media]",
          botResponse: "[ПРОПУЩЕНО — менеджер веде діалог]",
          responseTimeMs: 0,
          skipped: true,
          skipReason: "human_takeover",
        });
        continue;
      } else if (takeoverTime) {
        humanTakeover.delete(senderId);
      }

      let messageText;
      let imageDataUrl = null;

      // ── Story mention detection (only pure mentions without text) ──
      const hasText = event.message?.text && event.message.text.trim().length > 0;
      const isStoryMention =
        !hasText && (
          event.referral?.type === "STORY_MENTION" ||
          event.message?.attachments?.some((a) => a.type === "story_mention")
        );

      if (isStoryMention) {
        const lastShare = lastShareResponse.get(senderId);
        if (lastShare && Date.now() - lastShare < SHARE_RESPONSE_COOLDOWN) continue;
        lastShareResponse.set(senderId, Date.now());
        console.log(`[Webhook] Story mention from ${senderId} (no text) — no reply`);
        continue;
      }

      // ── Suppress duplicate story mentions only ──

      // ── Emoji reactions — silent ──
      const rawText = event.message?.text || "";
      const isReaction = event.reaction != null;
      const hasOnlyDigitsOrPunctuation = /^[\d\s:.,#*+\-()]+$/.test(rawText.trim());
      const isPureEmoji =
        rawText.length > 0 &&
        rawText.length <= 8 &&
        !hasOnlyDigitsOrPunctuation &&
        /^[\p{Emoji}\p{Emoji_Component}‍️\s]+$/u.test(rawText);
      if (isReaction || isPureEmoji) {
        console.log(`[Webhook] Emoji from ${senderId}: "${rawText || event.reaction?.emoji}" — ignoring`);
        continue;
      }

      // ── Regular message handling ──
      if (!messageText) {
        if (event.message?.text) {
          messageText = event.message.text;
        } else if (event.message?.attachments) {
          const types = event.message.attachments.map((a) => a.type);

          const audioAttachment = event.message.attachments.find((a) => a.type === "audio");
          if (audioAttachment && audioAttachment.payload?.url) {
            console.log(`[Webhook] Voice from ${senderId}, transcribing...`);
            const transcription = await transcribeAudio(audioAttachment.payload.url);
            messageText = transcription || "[Клієнт надіслав голосове повідомлення, яке не вдалося розпізнати]";
          } else if (types.includes("image")) {
            const imgAttachment = event.message.attachments.find((a) => a.type === "image");
            if (imgAttachment?.payload?.url) {
              imageDataUrl = await downloadImageAsBase64(imgAttachment.payload.url);
            }
            messageText = event.message.text || "";
          } else if (types.includes("share")) {
            const shareAtt = event.message.attachments.find((a) => a.type === "share");
            const shareUrl = shareAtt?.payload?.url || "";
            const shareImgUrl = shareAtt?.payload?.fallback_url || "";
            if (shareAtt?.payload?.url) {
              try {
                const imgUrl = shareAtt.payload.target?.image_url || shareAtt.payload.url;
                if (imgUrl && /\.(jpg|jpeg|png|webp)/i.test(imgUrl)) {
                  imageDataUrl = await downloadImageAsBase64(imgUrl);
                }
              } catch (e) { console.log("[Share] Could not download preview:", e.message); }
            }
            messageText = event.message.text || `[Клієнт поділився постом/рілсом з profit_gift — це зацікавленість розписаними лічильниками]`;
          } else if (types.includes("video") || types.includes("reel")) {
            messageText = event.message.text || "[Клієнт надіслав відео/рілс — ймовірно зацікавився розписаними лічильниками]";
          } else if (types.includes("story_mention")) {
            messageText = "[Клієнт згадав нас у сторіс]";
          } else {
            messageText = event.message.text || `[Клієнт надіслав: ${types.join(", ")}]`;
          }
        } else if (event.postback) {
          messageText = event.postback.payload || event.postback.title || "[кнопка]";
        } else {
          continue;
        }
      }

      console.log(`[Webhook] Message from ${senderId}: ${(messageText || "[image]").substring(0, 80)}`);


      // ── Message batching ──
      let queue = messageQueues.get(senderId);
      if (!queue) {
        queue = { messages: [], images: [], timer: null };
        messageQueues.set(senderId, queue);
      }

      if (messageText) queue.messages.push(messageText);
      if (imageDataUrl) queue.images.push(imageDataUrl);

      if (queue.timer) clearTimeout(queue.timer);
      queue.timer = setTimeout(async () => {
        const texts = [...queue.messages];
        const images = [...queue.images];
        queue.messages = [];
        queue.images = [];
        messageQueues.delete(senderId);

        console.log(`[Bot] Processing ${texts.length} text(s) + ${images.length} image(s) from ${senderId}`);

        try {
          const response = await processMessage(senderId, texts, images);
          await sendInstagramMessage(senderId, response);
        } catch (err) {
          console.error("[Bot] Fatal error:", err.message);
          try {
            await sendInstagramMessage(
              senderId,
              "Вибачте, сталася технічна помилка 😊 Зверніться до менеджера: +380933570808"
            );
          } catch {}
        }
      }, MESSAGE_BATCH_DELAY);
    }
  }
});

// ═══════════════════════════════════════════════════════════
//  ANALYTICS ENDPOINTS
// ═══════════════════════════════════════════════════════════

app.get("/analytics", (_req, res) => {
  const now = Date.now();
  const today = new Date().toISOString().split("T")[0];

  const totalEntries = conversationLog.length;
  const uniqueClients = new Set(conversationLog.map((e) => e.clientId)).size;

  const todayEntries = conversationLog.filter((e) => e.timestamp.startsWith(today));
  const todayClients = new Set(todayEntries.map((e) => e.clientId)).size;

  const handoffs = conversationLog.filter((e) => e.handoff).length;
  const orderSignals = conversationLog.filter((e) => e.orderSignal).length;
  const avgResponseTime = totalEntries > 0
    ? Math.round(conversationLog.reduce((sum, e) => sum + (e.responseTimeMs || 0), 0) / totalEntries)
    : 0;

  const clientStats = {};
  for (const entry of conversationLog) {
    if (!clientStats[entry.clientId]) {
      clientStats[entry.clientId] = { messages: 0, firstMessage: entry.timestamp, lastMessage: entry.timestamp };
    }
    clientStats[entry.clientId].messages++;
    clientStats[entry.clientId].lastMessage = entry.timestamp;
  }

  const avgMessagesPerClient = uniqueClients > 0
    ? Math.round((totalEntries / uniqueClients) * 10) / 10
    : 0;

  res.json({
    period: `Since server start (${new Date(SERVER_START_TIME).toISOString()})`,
    total: {
      messages: totalEntries,
      uniqueClients,
      handoffs,
      orderSignals,
      avgResponseTimeMs: avgResponseTime,
      avgMessagesPerClient,
    },
    today: {
      date: today,
      messages: todayEntries.length,
      uniqueClients: todayClients,
    },
    activeConversations: conversations.size,
    humanTakeoverActive: humanTakeover.size,
  });
});

app.get("/conversations", (req, res) => {
  const { client, limit = 100, date } = req.query;
  let filtered = [...conversationLog];

  if (client) {
    filtered = filtered.filter((e) => e.clientId === client);
  }
  if (date) {
    filtered = filtered.filter((e) => e.timestamp.startsWith(date));
  }

  const limited = filtered.slice(-Number(limit));

  res.json({
    total: filtered.length,
    showing: limited.length,
    entries: limited.map((e) => ({
      time: e.timestamp,
      client: e.clientId,
      message: e.clientMessage,
      response: e.botResponse,
      responseTime: e.responseTimeMs + "ms",
      handoff: e.handoff || false,
      order: e.orderSignal || false,
    })),
  });
});

app.get("/cleartakeover", (_req, res) => {
  const count = humanTakeover.size;
  const clients = [...humanTakeover.keys()];
  humanTakeover.clear();
  console.log(`[Takeover] Cleared all ${count} takeovers manually`);
  res.json({ cleared: count, clients });
});

app.get("/takeover-status", (_req, res) => {
  const entries = [];
  for (const [clientId, time] of humanTakeover) {
    const ago = Math.round((Date.now() - time) / 60000);
    const remaining = Math.max(0, Math.round((HUMAN_TAKEOVER_TTL - (Date.now() - time)) / 60000));
    entries.push({ clientId, startedMinAgo: ago, remainingMin: remaining });
  }
  res.json({ active: humanTakeover.size, entries });
});

app.get("/send-errors", (_req, res) => {
  res.json({ count: sendErrors.length, errors: sendErrors });
});

// ═══════════════════════════════════════════════════════════
//  START
// ═══════════════════════════════════════════════════════════

app.listen(PORT, async () => {
  console.log(`Profit Gift Bot running on port ${PORT}`);
  console.log(`  Webhook:    /webhook (GET verify, POST messages)`);
  console.log(`  Instagram:  ${INSTAGRAM_ACCESS_TOKEN ? "configured" : "NOT SET"}`);
  console.log(`  Claude:     ${ANTHROPIC_API_KEY ? "configured" : "NOT SET"}`);
  console.log(`  Telegram:   ${TELEGRAM_BOT_TOKEN ? "configured" : "NOT SET"}`);
  await fetchBotId();
});
