require('dotenv').config();
const { Telegraf, Markup } = require('telegraf');
const { pool } = require('./db');

const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_ID = String(process.env.ADMIN_ID || '').trim();
const GROUP_ID = String(process.env.GROUP_ID || '').trim(); // yakka (DM) rejimga kirish uchun ruxsat guruhi

if (!BOT_TOKEN) { console.error('BOT_TOKEN yo\'q'); process.exit(1); }
if (!ADMIN_ID) { console.error('ADMIN_ID yo\'q'); process.exit(1); }
if (!GROUP_ID) { console.error('GROUP_ID yo\'q'); process.exit(1); }

const bot = new Telegraf(BOT_TOKEN);
const TIMER_OPTIONS = [2, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50];
const MEDALS = ['🥇', '🥈', '🥉'];

// ---------- Yordamchi funksiyalar ----------
function truncate(str, max) {
  if (str.length <= max) return str;
  return str.slice(0, max - 1) + '…';
}

function shuffleArray(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function displayName(user) {
  return [user.first_name, user.last_name].filter(Boolean).join(' ') || (user.username ? '@' + user.username : String(user.id));
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Telegram 429 (Too Many Requests) bo'lsa, kutib qayta urinish
async function withRetry(fn, tries = 6) {
  for (let t = 0; ; t++) {
    try {
      return await fn();
    } catch (e) {
      const wait = e && e.response && e.response.parameters && e.response.parameters.retry_after;
      if (e && e.response && e.response.error_code === 429 && t < tries) {
        await sleep((wait || 5) * 1000 + 1000);
        continue;
      }
      throw e;
    }
  }
}

process.on('unhandledRejection', (err) => {
  console.error('Kutilmagan xato:', err && err.message);
  if (err && /409|Conflict/.test(String(err.message))) setTimeout(() => process.exit(1), 3000);
});

function parseQuestions(rawText) {
  const text = rawText.replace(/\r\n/g, '\n');
  const blocks = text.split(/(?=⁉️)/u).map(b => b.trim()).filter(b => b.startsWith('⁉️'));
  const questions = [];

  for (const block of blocks) {
    const lines = block.split('\n').map(l => l.trim()).filter(Boolean);
    let questionLines = [];
    const options = [];
    let correctLetter = null;
    let explanationLines = [];

    for (const line of lines) {
      if (line.startsWith('⁉️')) {
        questionLines.push(line.replace(/^⁉️/, '').trim());
      } else if (line.startsWith('🔷')) {
        const cleaned = line.replace(/^🔷️?/, '').trim();
        const m = cleaned.match(/^([A-D])\)?\s*(.*)$/u);
        if (m) {
          options.push({ letter: m[1].toUpperCase(), text: m[2].trim() });
        } else {
          const letter = String.fromCharCode(65 + options.length);
          options.push({ letter, text: cleaned });
        }
      } else if (line.startsWith('✅')) {
        let cleaned = line.replace(/^✅️?/, '').trim();
        cleaned = cleaned.replace(/^javob\s*:?\s*/i, '').trim();
        const m = cleaned.match(/^([A-D])\b/i);
        if (m) {
          correctLetter = m[1].toUpperCase();
        } else {
          const found = options.find(o => o.text.toLowerCase() === cleaned.toLowerCase());
          if (found) correctLetter = found.letter;
        }
      } else if (line.startsWith('⚠️')) {
        explanationLines.push(line.replace(/^⚠️/, '').trim());
      } else if (options.length === 0) {
        questionLines.push(line);
      } else if (correctLetter !== null) {
        explanationLines.push(line);
      }
    }

    const questionText = questionLines.join(' ').replace(/^\d+[\.\)]\s*/, '').trim();
    const correctIndex = options.findIndex(o => o.letter === correctLetter);
    const explanation = explanationLines.join(' ').trim();

    if (questionText && options.length >= 2 && correctIndex !== -1) {
      questions.push({
        question: questionText,
        options: options.map(o => o.text),
        correctIndex,
        explanation: explanation || null
      });
    }
  }

  return questions;
}

function isAdmin(ctx) {
  return String(ctx.from.id) === ADMIN_ID;
}

async function isSoloAllowed(userId) {
  if (String(userId) === ADMIN_ID) return true;
  try {
    const member = await bot.telegram.getChatMember(GROUP_ID, userId);
    return ['member', 'administrator', 'creator'].includes(member.status);
  } catch (e) {
    return false;
  }
}

// Savol izohini yuborish (yakka va guruh uchun umumiy)
async function sendExplanation(chatId, q, number) {
  if (!q.explanation) return;
  try {
    await withRetry(() => bot.telegram.sendMessage(
      chatId,
      truncate(`⚠️ ${number}-savol izohi:\n\n${q.explanation}`, 4000)
    ));
  } catch (e) {
    console.error('Izoh yuborilmadi:', e.message);
  }
}

// ---------- Bot qaysi guruhlarga admin ekanini kuzatish ----------
bot.on('my_chat_member', async (ctx) => {
  const chat = ctx.myChatMember.chat;
  if (chat.type !== 'group' && chat.type !== 'supergroup') return;
  const newStatus = ctx.myChatMember.new_chat_member.status;
  const isActiveAdmin = newStatus === 'administrator';

  await pool.query(
    `INSERT INTO groups (chat_id, title, is_active, updated_at)
     VALUES ($1,$2,$3, now())
     ON CONFLICT (chat_id) DO UPDATE SET title = $2, is_active = $3, updated_at = now()`,
    [chat.id, chat.title || String(chat.id), isActiveAdmin]
  );
});

// ---------- /yangiquiz ----------
const adminState = new Map();

bot.command('yangiquiz', (ctx) => {
  if (!isAdmin(ctx)) return ctx.reply('Bu buyruq faqat admin uchun.');
  adminState.set(ADMIN_ID, { step: 'title', title: '', description: '', questions: [] });
  ctx.reply('Test sarlavhasini kiriting:');
});

// ---------- /quizlarim ----------
bot.command('quizlarim', async (ctx) => {
  if (!isAdmin(ctx)) return ctx.reply('Bu buyruq faqat admin uchun.');
  const { rows } = await pool.query(
    `SELECT id, title, timer_seconds,
       (SELECT COUNT(*) FROM questions WHERE quiz_id = quizzes.id) AS qcount
     FROM quizzes WHERE created_by = $1 AND is_finished = true
     ORDER BY id DESC LIMIT 30`,
    [ADMIN_ID]
  );
  if (rows.length === 0) return ctx.reply('Hali tayyor testlar yo\'q.');

  const buttons = rows.map(r => [
    Markup.button.callback(`${r.title} (${r.qcount} ta, ${r.timer_seconds}s)`, `view_${r.id}`)
  ]);
  await ctx.reply('Testlaringiz:', Markup.inlineKeyboard(buttons));
});

async function sendQuizCard(ctx, quizId) {
  const { rows } = await pool.query(
    `SELECT q.title, q.timer_seconds, q.shuffle_all,
       (SELECT COUNT(*) FROM questions WHERE quiz_id = q.id) AS qcount
     FROM quizzes q WHERE q.id = $1`,
    [quizId]
  );
  if (rows.length === 0) return ctx.reply('Test topilmadi.');
  const q = rows[0];
  const botInfo = await bot.telegram.getMe();
  const link = `https://t.me/${botInfo.username}?start=quiz_${quizId}`;

  await ctx.reply(
    `📋 "${q.title}"\n\n` +
    `Savol: ${q.qcount} ta · ⏱ ${q.timer_seconds} soniya · 🔀 ${q.shuffle_all ? 'aralashtirilgan' : 'tartibda'}\n\n` +
    `Sharing link:\n${link}`,
    Markup.inlineKeyboard([
      [Markup.button.callback('▶️ Bu testni boshlash', `start_dm_${quizId}`)],
      [Markup.button.callback('👥 Guruhda testni boshlash', `pick_group_${quizId}`)],
      [Markup.button.callback('📤 Testni ulashish', `share_${quizId}`)],
      [Markup.button.callback('📊 Test statistikasi', `stats_${quizId}`)]
    ])
  );
}

bot.action(/view_(\d+)/, async (ctx) => {
  await ctx.answerCbQuery();
  await sendQuizCard(ctx, parseInt(ctx.match[1], 10));
});

// ---------- Admin FSM: test tuzish ----------
bot.on('text', async (ctx, next) => {
  const text = ctx.message.text;
  if (text.startsWith('/')) return next();

  if (isAdmin(ctx) && adminState.has(ADMIN_ID)) {
    const state = adminState.get(ADMIN_ID);

    if (state.step === 'title') {
      state.title = text.trim();
      state.step = 'description';
      return ctx.reply('Tavsif kiriting (muallif nomi, kanal linki va h.k.):');
    }

    if (state.step === 'description') {
      state.description = text.trim();
      state.step = 'questions';
      return ctx.reply(
        'Endi savollarni yuboring. Format:\n\n' +
        '⁉️1. Savol matni\n🔷️A) variant\n🔷️B) variant\n🔷️C) variant\n🔷️D) variant\n✅️C\n⚠️ Izoh (ixtiyoriy)\n\n' +
        'Bir nechtasini ketma-ket yuborishingiz mumkin.'
      );
    }

    if (state.step === 'questions') {
      const parsed = parseQuestions(text);
      if (parsed.length === 0) {
        return ctx.reply('Savol topilmadi. Formatni tekshiring.');
      }
      state.questions.push(...parsed);
      return ctx.reply(
        `Qo'shildi. Hozirda ${state.questions.length} ta savol bor.`,
        Markup.inlineKeyboard([
          [Markup.button.callback('➕ Davom etish', 'yq_continue')],
          [Markup.button.callback('✅ Yakunlash', 'yq_finish')]
        ])
      );
    }
  }

  return next();
});

bot.action('yq_continue', async (ctx) => {
  await ctx.answerCbQuery();
  await ctx.reply('Yana savol yuboring.');
});

bot.action('yq_finish', async (ctx) => {
  await ctx.answerCbQuery();
  if (!isAdmin(ctx) || !adminState.has(ADMIN_ID)) return;
  const state = adminState.get(ADMIN_ID);
  if (state.questions.length === 0) {
    return ctx.reply('Hech bo\'lmasa 1 ta savol kerak.');
  }
  state.step = 'shuffle';
  await ctx.reply(
    'Savollar va javob variantlari aralashtirilsinmi?',
    Markup.inlineKeyboard([
      [Markup.button.callback('🔀 Barchasini aralashtirish', 'yq_shuffle_yes')],
      [Markup.button.callback('➡️ Aralashtirmasdan', 'yq_shuffle_no')]
    ])
  );
});

bot.action(/yq_shuffle_(yes|no)/, async (ctx) => {
  await ctx.answerCbQuery();
  if (!isAdmin(ctx) || !adminState.has(ADMIN_ID)) return;
  const state = adminState.get(ADMIN_ID);
  state.shuffle = ctx.match[1] === 'yes';
  state.step = 'timer';
  const rows = [];
  for (let i = 0; i < TIMER_OPTIONS.length; i += 3) {
    rows.push(TIMER_OPTIONS.slice(i, i + 3).map(t => Markup.button.callback(`${t}s`, `yq_timer_${t}`)));
  }
  await ctx.reply('Har bir savolga qancha vaqt belgilansin?', Markup.inlineKeyboard(rows));
});

bot.action(/yq_timer_(\d+)/, async (ctx) => {
  await ctx.answerCbQuery();
  if (!isAdmin(ctx) || !adminState.has(ADMIN_ID)) return;
  const state = adminState.get(ADMIN_ID);
  const timer = parseInt(ctx.match[1], 10);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const quizRes = await client.query(
      'INSERT INTO quizzes (title, description, timer_seconds, shuffle_all, created_by, is_finished) VALUES ($1,$2,$3,$4,$5,true) RETURNING id',
      [state.title, state.description, timer, state.shuffle, ADMIN_ID]
    );
    const quizId = quizRes.rows[0].id;
    let order = 0;
    for (const q of state.questions) {
      await client.query(
        'INSERT INTO questions (quiz_id, question_text, options, correct_index, order_index, explanation) VALUES ($1,$2,$3,$4,$5,$6)',
        [quizId, q.question, JSON.stringify(q.options), q.correctIndex, order++, q.explanation]
      );
    }
    await client.query('COMMIT');
    adminState.delete(ADMIN_ID);
    await sendQuizCard(ctx, quizId);
  } catch (e) {
    await client.query('ROLLBACK');
    console.error(e);
    ctx.reply('Xatolik: test saqlanmadi. ' + e.message);
  } finally {
    client.release();
  }
});

// ---------- Test yuklash ----------
async function loadQuiz(quizId) {
  const quizRes = await pool.query('SELECT * FROM quizzes WHERE id = $1', [quizId]);
  if (quizRes.rows.length === 0) return null;
  const quiz = quizRes.rows[0];
  const qRes = await pool.query('SELECT * FROM questions WHERE quiz_id = $1 ORDER BY order_index', [quizId]);
  quiz.questions = qRes.rows.map(r => ({
    text: r.question_text,
    options: r.options,
    correctIndex: r.correct_index,
    explanation: r.explanation
  }));
  return quiz;
}

function buildRuntimeQuestions(quiz) {
  let qs = quiz.questions.map(q => ({ ...q, options: q.options.slice() }));
  if (quiz.shuffle_all) {
    qs = shuffleArray(qs).map(q => {
      const indexed = q.options.map((text, i) => ({ text, orig: i }));
      const shuffled = shuffleArray(indexed);
      const newCorrect = shuffled.findIndex(o => o.orig === q.correctIndex);
      return { text: q.text, options: shuffled.map(o => o.text), correctIndex: newCorrect, explanation: q.explanation };
    });
  }
  return qs;
}

const pollMeta = new Map(); // poll_id -> meta

// ==================== YAKKA (DM) REJIM ====================
const dmSessions = new Map(); // userId -> session

async function startDmQuiz(userId, quizId, username) {
  const quiz = await loadQuiz(quizId);
  if (!quiz) return bot.telegram.sendMessage(userId, 'Test topilmadi.');
  const questions = buildRuntimeQuestions(quiz);
  dmSessions.set(userId, {
    quizId, title: quiz.title, questions, index: 0, score: 0,
    timer: quiz.timer_seconds, missStreak: 0, username
  });

  await bot.telegram.sendMessage(
    userId,
    `🎯 "${quiz.title}" testi.\n${questions.length} ta savol, har biriga ${quiz.timer_seconds} soniya.\n\nTayyor bo'lsangiz tugmani bosing.`,
    Markup.inlineKeyboard([[Markup.button.callback('✅ Tayyorman', `dm_ready_${quizId}`)]])
  );
}

bot.action(/dm_ready_(\d+)/, async (ctx) => {
  await ctx.answerCbQuery();
  const userId = ctx.from.id;
  if (!dmSessions.has(userId)) return;
  await sendDmQuestion(userId);
});

async function sendDmQuestion(userId) {
  const session = dmSessions.get(userId);
  if (!session) return;
  const q = session.questions[session.index];
  const questionText = truncate(`[${session.index + 1}/${session.questions.length}] ${q.text}`, 300);
  const opts = q.options.slice(0, 10).map(o => truncate(o, 100));

  const sent = await bot.telegram.sendPoll(userId, questionText, opts, {
    type: 'quiz',
    correct_option_id: q.correctIndex,
    is_anonymous: false,
    open_period: Math.max(5, session.timer)
  });

  session.currentPollId = sent.poll.id;
  session.currentMessageId = sent.message_id;
  session.handled = false;

  pollMeta.set(sent.poll.id, { mode: 'dm', userId, index: session.index });

  session.timeoutHandle = setTimeout(() => handleDmTimeout(userId, session.index), (session.timer + 2) * 1000);
}

async function handleDmAnswered(userId, isCorrect) {
  const session = dmSessions.get(userId);
  if (!session || session.handled) return;
  session.handled = true;
  clearTimeout(session.timeoutHandle);
  pollMeta.delete(session.currentPollId);

  try { await bot.telegram.stopPoll(userId, session.currentMessageId); } catch (e) {}

  if (isCorrect) session.score++;
  session.missStreak = 0;

  // Javob belgilandi: izohi bo'lsa darhol yuboriladi
  await sendExplanation(userId, session.questions[session.index], session.index + 1);

  await advanceDm(userId);
}

async function handleDmTimeout(userId, index) {
  const session = dmSessions.get(userId);
  if (!session || session.handled || session.index !== index) return;
  session.handled = true;
  pollMeta.delete(session.currentPollId);

  const q = session.questions[session.index];
  session.missStreak++;

  await bot.telegram.sendMessage(
    userId,
    `⏱ Vaqt tugadi. To'g'ri javob: ${q.options[q.correctIndex]}`
  );

  // Belgilanmadi, vaqt tugadi: izohi bo'lsa darhol yuboriladi
  await sendExplanation(userId, q, session.index + 1);

  // Admin uchun cheklov yo'q: 3 ta ketma-ket javobsiz qolsa ham to'xtamaydi
  if (String(userId) !== ADMIN_ID && session.missStreak >= 3) {
    dmSessions.set(userId, { ...session, paused: true });
    return bot.telegram.sendMessage(
      userId,
      'Siz ketma-ket 3 ta savolga javob bermadingiz. Test to\'xtatildi.',
      Markup.inlineKeyboard([[Markup.button.callback('▶️ Davom etish', 'dm_resume')]])
    );
  }

  await advanceDm(userId);
}

bot.action('dm_resume', async (ctx) => {
  await ctx.answerCbQuery();
  const userId = ctx.from.id;
  const session = dmSessions.get(userId);
  if (!session) return;
  session.missStreak = 0;
  await advanceDm(userId);
});

async function advanceDm(userId) {
  const session = dmSessions.get(userId);
  if (!session) return;
  session.index++;

  if (session.index >= session.questions.length) {
    const questions = session.questions;
    const score = session.score;
    dmSessions.delete(userId);
    await pool.query(
      'INSERT INTO attempts (quiz_id, user_id, username, score, total) VALUES ($1,$2,$3,$4,$5)',
      [session.quizId, userId, session.username, score, questions.length]
    );
    await bot.telegram.sendMessage(userId, `🏁 Test yakunlandi.\nNatija: ${score}/${questions.length}`);
    return;
  }

  await sendDmQuestion(userId);
}

// ==================== GURUH REJIMI ====================
const groupWaitingRooms = new Map(); // chatId -> { quizId, participants: Set, messageId, started }
const groupActiveSessions = new Map(); // chatId -> boolean
const groupQueues = new Map(); // chatId -> [quizId, quizId, ...]

bot.action(/pick_group_(\d+)/, async (ctx) => {
  await ctx.answerCbQuery();
  if (!isAdmin(ctx)) return;
  const quizId = parseInt(ctx.match[1], 10);
  const { rows } = await pool.query('SELECT chat_id, title FROM groups WHERE is_active = true ORDER BY title');
  if (rows.length === 0) {
    return ctx.reply('Bot hali hech qanday guruhda admin emas. Avval botni kerakli guruhga admin qilib qo\'shing.');
  }
  const buttons = rows.map(r => [Markup.button.callback(r.title, `group_go_${quizId}_${r.chat_id}`)]);
  await ctx.reply('Qaysi guruhda test boshlansin?', Markup.inlineKeyboard(buttons));
});

bot.action(/group_go_(\d+)_(-?\d+)/, async (ctx) => {
  await ctx.answerCbQuery();
  if (!isAdmin(ctx)) return;
  const quizId = parseInt(ctx.match[1], 10);
  const chatId = ctx.match[2];

  const isBusy = groupActiveSessions.get(chatId) || groupWaitingRooms.has(chatId);

  if (isBusy) {
    const queue = groupQueues.get(chatId) || [];
    queue.push(quizId);
    groupQueues.set(chatId, queue);
    const position = queue.length + 1; // hozirgi ishlayotgani/kutayotgani 1-o'rin hisoblanadi
    return ctx.reply(`Bu guruhda hozir test bor. Yangi test navbatga qo'yildi (${position}-navbat).`);
  }

  const quiz = await loadQuiz(quizId);
  if (!quiz) return ctx.reply('Test topilmadi.');

  const sent = await bot.telegram.sendMessage(
    chatId,
    `🎯 "${quiz.title}" testi boshlanmoqchi!\n${quiz.questions.length} ta savol, har biriga ${quiz.timer_seconds} soniya.\n\nIshtirok etish uchun "Tayyorman" tugmasini bosing (bitta kishi bossa ham boshlanadi).\n\n👥 Tayyor: 0`,
    Markup.inlineKeyboard([[Markup.button.callback('✅ Tayyorman', `group_ready_${quizId}_${chatId}`)]])
  );

  groupWaitingRooms.set(chatId, {
    quizId, participants: new Set(), messageId: sent.message_id, started: false
  });

  await ctx.reply(`Test "${quiz.title}" guruhga yuborildi. Birinchi bosgan kishi bilan boshlanadi.`);
});

bot.action(/group_ready_(\d+)_(-?\d+)/, async (ctx) => {
  await ctx.answerCbQuery('Qo\'shildingiz!');
  const chatId = ctx.match[2];
  const room = groupWaitingRooms.get(chatId);
  if (!room || room.started) return;

  room.participants.add(ctx.from.id);

  try {
    await bot.telegram.editMessageText(
      chatId, room.messageId, undefined,
      `🎯 Test boshlanmoqchi!\n\nIshtirok etish uchun "Tayyorman" tugmasini bosing (bitta kishi bossa ham boshlanadi).\n\n👥 Tayyor: ${room.participants.size}`,
      Markup.inlineKeyboard([[Markup.button.callback('✅ Tayyorman', `group_ready_${room.quizId}_${chatId}`)]])
    );
  } catch (e) {}

  if (room.participants.size >= 1 && !room.started) {
    room.started = true;
    startGroupQuiz(chatId, room.quizId);
  }
});

async function startGroupQuiz(chatId, quizId) {
  groupActiveSessions.set(chatId, true);
  const quiz = await loadQuiz(quizId);
  const questions = buildRuntimeQuestions(quiz);
  const scores = new Map(); // userId -> { score, username }

  await bot.telegram.sendMessage(chatId, `🚀 "${quiz.title}" testi boshlandi! Omad!`);

  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    const questionText = truncate(q.text, 300);
    const opts = q.options.slice(0, 10).map(o => truncate(o, 100));

    const sent = await withRetry(() => bot.telegram.sendPoll(chatId, questionText, opts, {
      type: 'quiz',
      correct_option_id: q.correctIndex,
      is_anonymous: false,
      open_period: Math.max(5, quiz.timer_seconds)
    }));

    pollMeta.set(sent.poll.id, { mode: 'group', chatId, index: i, correctIndex: q.correctIndex, scores });
    if (quiz.timer_seconds < 5) {
      // Telegram open_period kamida 5s: qisqa taymerda so'rovnomani o'zimiz yopamiz
      await sleep(quiz.timer_seconds * 1000);
      try { await withRetry(() => bot.telegram.stopPoll(chatId, sent.message_id)); } catch (e) {}
      await sleep(2500); // guruhga tezlik chegarasi (taxminan 20 xabar/daqiqa)
    } else {
      await sleep((quiz.timer_seconds + 2) * 1000);
    }
    pollMeta.delete(sent.poll.id);

    // Savol vaqti tugadi: izohi bo'lsa darhol guruhga tashlanadi, keyin keyingi savol
    await sendExplanation(chatId, q, i + 1);
  }

  const results = [...scores.entries()].sort((a, b) => b[1].score - a[1].score);
  let text = `🏁 "${quiz.title}" testi yakunlandi!\n\n`;
  if (results.length === 0) {
    text += 'Hech kim javob bermadi.';
  } else {
    results.forEach(([userId, data], i) => {
      const medal = MEDALS[i] || `${i + 1}.`;
      text += `${medal} ${data.username}: ${data.score}/${questions.length}\n`;
    });
  }
  await bot.telegram.sendMessage(chatId, text);

  for (const [userId, data] of results) {
    await pool.query(
      'INSERT INTO attempts (quiz_id, user_id, username, score, total) VALUES ($1,$2,$3,$4,$5)',
      [quizId, userId, data.username, data.score, questions.length]
    );
  }

  groupWaitingRooms.delete(chatId);
  groupActiveSessions.delete(chatId);

  const queue = groupQueues.get(chatId) || [];
  if (queue.length > 0) {
    const nextQuizId = queue.shift();
    groupQueues.set(chatId, queue);
    await bot.telegram.sendMessage(chatId, `⏳ Navbatdagi test 30 soniyadan so'ng avtomatik boshlanadi.`);
    setTimeout(() => {
      startGroupQuiz(chatId, nextQuizId);
    }, 30000);
  }
}

// ---------- Poll javoblari (umumiy) ----------
bot.on('poll_answer', async (ctx) => {
  const answer = ctx.pollAnswer;
  const meta = pollMeta.get(answer.poll_id);
  if (!meta) return;

  if (meta.mode === 'dm') {
    if (meta.userId !== answer.user.id) return;
    const session = dmSessions.get(meta.userId);
    if (!session || session.index !== meta.index) return;
    const isCorrect = answer.option_ids.includes(session.questions[session.index].correctIndex);
    handleDmAnswered(meta.userId, isCorrect);
  }

  if (meta.mode === 'group') {
    const userId = answer.user.id;
    const username = displayName(answer.user);
    const isCorrect = answer.option_ids.includes(meta.correctIndex);
    if (!meta.scores.has(userId)) meta.scores.set(userId, { score: 0, username });
    if (isCorrect) meta.scores.get(userId).score++;
  }
});

// ---------- Ulashish va statistika ----------
bot.action(/share_(\d+)/, async (ctx) => {
  await ctx.answerCbQuery();
  const quizId = parseInt(ctx.match[1], 10);
  const botInfo = await bot.telegram.getMe();
  const link = `https://t.me/${botInfo.username}?start=quiz_${quizId}`;
  await ctx.reply(`Ulashish uchun link:\n${link}`);
});

bot.action(/stats_(\d+)/, async (ctx) => {
  await ctx.answerCbQuery();
  const quizId = parseInt(ctx.match[1], 10);

  const { rows } = await pool.query(
    `SELECT DISTINCT ON (user_id) user_id, username, score, total
     FROM attempts
     WHERE quiz_id = $1
     ORDER BY user_id, taken_at ASC`,
    [quizId]
  );

  if (rows.length === 0) return ctx.reply('Hali hech kim bu testni topshirmagan.');

  const total = rows[0].total;
  const avgScore = rows.reduce((sum, r) => sum + r.score, 0) / rows.length;
  const avgPct = Math.round((avgScore / total) * 100);
  const best = rows.reduce((a, b) => (b.score > a.score ? b : a));
  const bestPct = Math.round((best.score / best.total) * 100);

  let praise = '👏 Yaxshi faollik!';
  if (avgPct >= 80) praise = '🎉 Zo\'r natijalar!';
  else if (avgPct < 40) praise = '💪 Ko\'proq mashq qilish kerak.';

  await ctx.reply(
    `📊 Test statistikasi\n\n` +
    `👥 Ishtirokchilar: ${rows.length} kishi\n` +
    `📈 O'rtacha natija: ${avgPct}%\n` +
    `🏆 Eng yaxshi: ${best.username || best.user_id} — ${best.score}/${best.total} (${bestPct}%)\n\n` +
    `${praise}\n\n` +
    `(Faqat har kimning birinchi urinishi hisoblangan)`
  );
});

// ---------- Bu testni boshlash tugmasi (kartadan) ----------
bot.action(/start_dm_(\d+)/, async (ctx) => {
  await ctx.answerCbQuery();
  const quizId = parseInt(ctx.match[1], 10);
  const userId = ctx.from.id;
  const allowed = await isSoloAllowed(userId);
  if (!allowed) return ctx.reply('Bu bot faqat belgilangan guruh a\'zolari uchun.');
  const username = displayName(ctx.from);
  await startDmQuiz(userId, quizId, username);
});

// ---------- /start ----------
bot.start(async (ctx) => {
  const payload = ctx.startPayload;
  if (payload && payload.startsWith('quiz_')) {
    const quizId = parseInt(payload.replace('quiz_', ''), 10);
    const userId = ctx.from.id;
    const allowed = await isSoloAllowed(userId);
    if (!allowed) return ctx.reply('Bu bot faqat belgilangan guruh a\'zolari uchun.');
    const username = displayName(ctx.from);
    return startDmQuiz(userId, quizId, username);
  }

  if (isAdmin(ctx)) {
    return ctx.reply('Salom! Yangi viktorina yaratish uchun /yangiquiz, tayyor testlaringizni ko\'rish uchun /quizlarim buyrug\'ini yuboring.');
  }
  ctx.reply('Salom! Testni boshlash uchun sizga yuborilgan link orqali kiring.');
});

bot.launch().catch((err) => {
  // Polling to'xtasa (masalan 409: eski nusxa hali ishlayapti) — jarayonni yopamiz, Railway qayta ishga tushiradi
  console.error('Polling to\'xtadi:', err && err.message);
  setTimeout(() => process.exit(1), 3000);
});
console.log('Bot ishga tushdi.');

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
