require('dotenv').config();

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const Groq = require('groq-sdk');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const fs = require('fs');

// ── sql.js setup (pure JavaScript SQLite, no C++ tools needed!) ───────────────
const initSqlJs = require('sql.js');
const DB_PATH = path.join(__dirname, 'database.bin');

let db;

async function initDB() {
  const SQL = await initSqlJs();
  if (fs.existsSync(DB_PATH)) {
    const fileBuffer = fs.readFileSync(DB_PATH);
    db = new SQL.Database(fileBuffer);
  } else {
    db = new SQL.Database();
  }

  db.run(`
    CREATE TABLE IF NOT EXISTS surveys (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      research_goal TEXT NOT NULL,
      target_audience TEXT DEFAULT '',
      status TEXT DEFAULT 'active',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS questions (
      id TEXT PRIMARY KEY,
      survey_id TEXT NOT NULL,
      text TEXT NOT NULL,
      type TEXT DEFAULT 'open',
      order_index INTEGER DEFAULT 0,
      follow_up_logic TEXT DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS responses (
      id TEXT PRIMARY KEY,
      survey_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      channel TEXT DEFAULT 'web',
      completed INTEGER DEFAULT 0,
      started_at TEXT DEFAULT (datetime('now')),
      completed_at TEXT DEFAULT NULL
    );
    CREATE TABLE IF NOT EXISTS answers (
      id TEXT PRIMARY KEY,
      response_id TEXT NOT NULL,
      question_id TEXT NOT NULL,
      answer_text TEXT NOT NULL,
      sentiment TEXT DEFAULT 'neutral',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS insights (
      id TEXT PRIMARY KEY,
      survey_id TEXT NOT NULL,
      generated_at TEXT DEFAULT (datetime('now')),
      themes TEXT DEFAULT '[]',
      sentiment_summary TEXT DEFAULT '{}',
      key_pain_points TEXT DEFAULT '[]',
      patterns TEXT DEFAULT '[]',
      recommendations TEXT DEFAULT '[]',
      executive_summary TEXT DEFAULT '',
      action_plan TEXT DEFAULT '[]'
    );
  `);
  saveDB();
  console.log('Database ready');
}

function saveDB() {
  const data = db.export();
  fs.writeFileSync(DB_PATH, Buffer.from(data));
}

function dbAll(sql, params = []) {
  try {
    const stmt = db.prepare(sql);
    stmt.bind(params);
    const rows = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    stmt.free();
    return rows;
  } catch (e) {
    console.error('dbAll error:', e.message);
    return [];
  }
}

function dbGet(sql, params = []) {
  return dbAll(sql, params)[0] || null;
}

function dbRun(sql, params = []) {
  db.run(sql, params);
  saveDB();
}

const app = express();
const PORT = process.env.PORT || 5000;

app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({ origin: process.env.FRONTEND_URL || 'http://localhost:3000', credentials: true }));
app.use(express.json({ limit: '5mb' }));
app.use(rateLimit({ windowMs: 15 * 60 * 1000, max: 200 }));

const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });

async function callAI(systemPrompt, userMessage, maxTokens = 2000) {
  const result = await groq.chat.completions.create({
    model: 'llama-3.3-70b-versatile',
    max_tokens: maxTokens,
    temperature: 0.7,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userMessage }
    ]
  });
  return result.choices[0].message.content;
}

function safeJson(text) {
  try {
    const clean = text.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
    return JSON.parse(clean);
  } catch {
    try {
      const match = text.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
      if (match) return JSON.parse(match[1]);
    } catch { }
    return null;
  }
}

app.get('/api/health', (req, res) => res.json({ status: 'ok', timestamp: new Date() }));

app.post('/api/surveys/generate', async (req, res) => {
  try {
    const { researchGoal, targetAudience, numQuestions = 5 } = req.body;
    if (!researchGoal) return res.status(400).json({ error: 'researchGoal is required' });

    const prompt = `You are an expert market researcher. Generate a conversational survey with exactly ${numQuestions} questions.

Research Goal: ${researchGoal}
Target Audience: ${targetAudience || 'General users'}

Return ONLY valid JSON with this exact structure (no markdown, no explanation):
{
  "title": "Survey title here",
  "questions": [
    { "text": "Question text", "type": "open", "follow_up_logic": "optional probe logic" }
  ]
}`;

    const raw = await callAI('You are a research expert. Return only valid JSON, nothing else.', prompt);
    const parsed = safeJson(raw);
    if (!parsed || !parsed.questions) return res.status(500).json({ error: 'AI returned invalid format. Please try again.' });

    const surveyId = uuidv4();
    dbRun('INSERT INTO surveys (id, title, research_goal, target_audience) VALUES (?, ?, ?, ?)',
      [surveyId, parsed.title, researchGoal, targetAudience || '']);

    const questionIds = [];
    parsed.questions.forEach((q, i) => {
      const qid = uuidv4();
      questionIds.push(qid);
      dbRun('INSERT INTO questions (id, survey_id, text, type, order_index, follow_up_logic) VALUES (?, ?, ?, ?, ?, ?)',
        [qid, surveyId, q.text, q.type || 'open', i, q.follow_up_logic || '']);
    });

    res.json({ surveyId, title: parsed.title, questions: parsed.questions.map((q, i) => ({ id: questionIds[i], ...q })) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/surveys/:id', (req, res) => {
  const survey = dbGet('SELECT * FROM surveys WHERE id = ?', [req.params.id]);
  if (!survey) return res.status(404).json({ error: 'Survey not found' });
  const questions = dbAll('SELECT * FROM questions WHERE survey_id = ? ORDER BY order_index', [req.params.id]);
  res.json({ ...survey, questions });
});

app.get('/api/surveys', (req, res) => {
  const surveys = dbAll('SELECT * FROM surveys ORDER BY created_at DESC');
  const withCounts = surveys.map(s => {
    const cnt = dbGet('SELECT COUNT(*) as c FROM responses WHERE survey_id = ? AND completed = 1', [s.id]);
    return { ...s, response_count: cnt ? cnt.c : 0 };
  });
  res.json(withCounts);
});

app.delete('/api/surveys/:id', (req, res) => {
  const id = req.params.id;
  dbRun('DELETE FROM answers WHERE response_id IN (SELECT id FROM responses WHERE survey_id = ?)', [id]);
  dbRun('DELETE FROM responses WHERE survey_id = ?', [id]);
  dbRun('DELETE FROM questions WHERE survey_id = ?', [id]);
  dbRun('DELETE FROM insights WHERE survey_id = ?', [id]);
  dbRun('DELETE FROM surveys WHERE id = ?', [id]);
  res.json({ success: true });
});

app.post('/api/surveys/:id/responses/start', (req, res) => {
  const survey = dbGet('SELECT id FROM surveys WHERE id = ?', [req.params.id]);
  if (!survey) return res.status(404).json({ error: 'Survey not found' });
  const responseId = uuidv4();
  const sessionId = uuidv4();
  dbRun('INSERT INTO responses (id, survey_id, session_id, channel) VALUES (?, ?, ?, ?)',
    [responseId, req.params.id, sessionId, req.body.channel || 'web']);
  res.json({ responseId, sessionId });
});

app.post('/api/responses/:responseId/answer', async (req, res) => {
  try {
    const { questionId, answerText } = req.body;
    if (!answerText) return res.status(400).json({ error: 'answerText required' });

    const response = dbGet('SELECT * FROM responses WHERE id = ?', [req.params.responseId]);
    if (!response) return res.status(404).json({ error: 'Response session not found' });
    const question = dbGet('SELECT * FROM questions WHERE id = ?', [questionId]);

    let sentiment = 'neutral';
    try {
      const s = await callAI('Reply with exactly one word: positive, neutral, or negative.', answerText, 10);
      const c = s.trim().toLowerCase();
      if (c.includes('positive')) sentiment = 'positive';
      else if (c.includes('negative')) sentiment = 'negative';
    } catch { }

    dbRun('INSERT INTO answers (id, response_id, question_id, answer_text, sentiment) VALUES (?, ?, ?, ?, ?)',
      [uuidv4(), req.params.responseId, questionId, answerText, sentiment]);

    let followUp = null;
    if (question && question.follow_up_logic && question.follow_up_logic.trim()) {
      try {
        const fu = await callAI(
          'You are a friendly researcher. Generate ONE natural follow-up question. Reply with only the question.',
          `Answer: "${answerText}"\nProbe: ${question.follow_up_logic}`, 150);
        followUp = fu.trim().replace(/^["']|["']$/g, '');
      } catch { }
    }

    res.json({ sentiment, followUp });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/responses/:responseId/complete', (req, res) => {
  dbRun("UPDATE responses SET completed = 1, completed_at = datetime('now') WHERE id = ?", [req.params.responseId]);
  res.json({ success: true });
});

app.post('/api/surveys/:id/insights/generate', async (req, res) => {
  try {
    const surveyId = req.params.id;
    const survey = dbGet('SELECT * FROM surveys WHERE id = ?', [surveyId]);
    if (!survey) return res.status(404).json({ error: 'Survey not found' });

    const answers = dbAll(`
      SELECT a.answer_text, a.sentiment, q.text as question_text
      FROM answers a JOIN questions q ON a.question_id = q.id
      JOIN responses r ON a.response_id = r.id WHERE r.survey_id = ?`, [surveyId]);

    if (answers.length === 0) return res.status(400).json({ error: 'No responses yet. Share the survey link to collect responses first.' });

    const answerBlock = answers.map(a => `Q: ${a.question_text}\nA: ${a.answer_text} [${a.sentiment}]`).join('\n\n');

    const prompt = `Analyse these survey responses for research goal: "${survey.research_goal}"

RESPONSES:
${answerBlock}

Return ONLY valid JSON (no markdown):
{
  "themes": ["theme1","theme2","theme3","theme4"],
  "sentiment_summary": {"positive_pct":40,"neutral_pct":35,"negative_pct":25,"overall":"mixed"},
  "key_pain_points": ["pain1","pain2","pain3"],
  "patterns": ["pattern1","pattern2","pattern3"],
  "recommendations": ["rec1","rec2","rec3"],
  "executive_summary": "2-3 sentence summary of findings.",
  "action_plan": [
    {"priority":"High","action":"Action text","rationale":"Why this matters"},
    {"priority":"Medium","action":"Action text","rationale":"Why this matters"},
    {"priority":"Low","action":"Action text","rationale":"Why this matters"}
  ]
}`;

    const raw = await callAI('You are a strategic analyst. Return only valid JSON.', prompt, 3000);
    const parsed = safeJson(raw);
    if (!parsed) return res.status(500).json({ error: 'AI returned invalid format. Please try again.' });

    const insightId = uuidv4();
    dbRun(`INSERT INTO insights (id, survey_id, themes, sentiment_summary, key_pain_points, patterns, recommendations, executive_summary, action_plan)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [insightId, surveyId,
        JSON.stringify(parsed.themes || []),
        JSON.stringify(parsed.sentiment_summary || {}),
        JSON.stringify(parsed.key_pain_points || []),
        JSON.stringify(parsed.patterns || []),
        JSON.stringify(parsed.recommendations || []),
        parsed.executive_summary || '',
        JSON.stringify(parsed.action_plan || [])]);

    res.json({ insightId, ...parsed });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/surveys/:id/insights', (req, res) => {
  const insight = dbGet('SELECT * FROM insights WHERE survey_id = ? ORDER BY generated_at DESC LIMIT 1', [req.params.id]);
  if (!insight) return res.json(null);
  res.json({
    ...insight,
    themes: JSON.parse(insight.themes || '[]'),
    sentiment_summary: JSON.parse(insight.sentiment_summary || '{}'),
    key_pain_points: JSON.parse(insight.key_pain_points || '[]'),
    patterns: JSON.parse(insight.patterns || '[]'),
    recommendations: JSON.parse(insight.recommendations || '[]'),
    action_plan: JSON.parse(insight.action_plan || '[]'),
  });
});

app.get('/api/surveys/:id/stats', (req, res) => {
  const total = dbGet('SELECT COUNT(*) as c FROM responses WHERE survey_id = ?', [req.params.id]);
  const completed = dbGet('SELECT COUNT(*) as c FROM responses WHERE survey_id = ? AND completed = 1', [req.params.id]);
  const answers = dbAll('SELECT a.sentiment FROM answers a JOIN responses r ON a.response_id = r.id WHERE r.survey_id = ?', [req.params.id]);
  const sentimentCounts = { positive: 0, neutral: 0, negative: 0 };
  answers.forEach(a => { if (sentimentCounts[a.sentiment] !== undefined) sentimentCounts[a.sentiment]++; });
  const t = total ? total.c : 0;
  const c = completed ? completed.c : 0;
  res.json({ total: t, completed: c, completion_rate: t > 0 ? Math.round((c / t) * 100) : 0, sentimentCounts, answer_count: answers.length });
});

initDB().then(() => {
  app.listen(PORT, () => {
    console.log(`✅ Server running on http://localhost:${PORT}`);
    console.log(`📊 Health check: http://localhost:${PORT}/api/health`);
  });
}).catch(err => { console.error('Failed to start:', err); process.exit(1); });
