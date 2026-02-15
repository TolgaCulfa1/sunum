const express = require('express');
const cors = require('cors');
const path = require('path');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
require('dotenv').config();

const { Mistral } = require('@mistralai/mistralai');
const Database = require('better-sqlite3');

const app = express();
const PORT = process.env.PORT || 2000;
const JWT_SECRET = process.env.JWT_SECRET || 'crystal-ai-secret-key-2024';

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Database setup
const db = new Database(path.join(__dirname, 'crystal.db'));
db.pragma('journal_mode = WAL');

db.exec(`
    CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        email TEXT UNIQUE NOT NULL,
        password TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS presentations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        title TEXT NOT NULL,
        data TEXT NOT NULL,
        theme TEXT DEFAULT 'dark',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS usage_stats (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        date TEXT NOT NULL,
        count INTEGER DEFAULT 0,
        UNIQUE(user_id, date)
    );
`);

// Mistral AI
const mistral = new Mistral({
    apiKey: process.env.MISTRAL_API_KEY
});

// Model mapping
const MODEL_MAP = {
    'cry-5.2-kx3d': 'mistral-large-2411',
    'cry-4.6-kx1d': 'mistral-medium',
    'cry-2.3-ky1d': 'mistral-small-2402'
};

const DAILY_SLIDE_LIMIT = 20;

// Helper: Check and Increment Usage
function checkAndIncrementLimit(userId, slideCount) {
    const today = new Date().toISOString().split('T')[0];

    // Get current usage
    let usage = db.prepare('SELECT count FROM usage_stats WHERE user_id = ? AND date = ?').get(userId, today);

    if (!usage) {
        // Initialize for today
        db.prepare('INSERT INTO usage_stats (user_id, date, count) VALUES (?, ?, 0)').run(userId, today);
        usage = { count: 0 };
    }

    if (usage.count + slideCount > DAILY_SLIDE_LIMIT) {
        throw new Error(`Günlük slayt limitiniz (${DAILY_SLIDE_LIMIT}) doldu. Bugün ${usage.count} slayt oluşturdunuz, ${slideCount} tane daha oluşturamazsınız.`);
    }

    return () => {
        db.prepare('UPDATE usage_stats SET count = count + ? WHERE user_id = ? AND date = ?').run(slideCount, userId, today);
    };
}

// Auth middleware
function authMiddleware(req, res, next) {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.status(401).json({ error: 'Yetkilendirme gerekli' });
    try {
        const decoded = jwt.verify(token, JWT_SECRET);
        req.userId = decoded.userId;
        req.username = decoded.username;
        next();
    } catch {
        return res.status(401).json({ error: 'Geçersiz token' });
    }
}

// ==================== AUTH ROUTES ====================
app.post('/api/auth/register', async (req, res) => {
    try {
        const { username, email, password } = req.body;
        if (!username || !email || !password) {
            return res.status(400).json({ error: 'Tüm alanlar zorunludur' });
        }
        if (password.length < 6) {
            return res.status(400).json({ error: 'Şifre en az 6 karakter olmalı' });
        }
        const existingUser = db.prepare('SELECT id FROM users WHERE email = ? OR username = ?').get(email, username);
        if (existingUser) {
            return res.status(400).json({ error: 'Bu kullanıcı adı veya e-posta zaten kullanılıyor' });
        }
        const hashedPassword = await bcrypt.hash(password, 10);
        const result = db.prepare('INSERT INTO users (username, email, password) VALUES (?, ?, ?)').run(username, email, hashedPassword);
        const token = jwt.sign({ userId: result.lastInsertRowid, username }, JWT_SECRET, { expiresIn: '7d' });
        res.json({ success: true, token, username });
    } catch (error) {
        console.error('Register error:', error);
        res.status(500).json({ error: 'Kayıt sırasında bir hata oluştu' });
    }
});

app.post('/api/auth/login', async (req, res) => {
    try {
        const { email, password } = req.body;
        if (!email || !password) {
            return res.status(400).json({ error: 'E-posta ve şifre gerekli' });
        }
        const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
        if (!user) {
            return res.status(400).json({ error: 'Geçersiz e-posta veya şifre' });
        }
        const validPassword = await bcrypt.compare(password, user.password);
        if (!validPassword) {
            return res.status(400).json({ error: 'Geçersiz e-posta veya şifre' });
        }
        const token = jwt.sign({ userId: user.id, username: user.username }, JWT_SECRET, { expiresIn: '7d' });
        res.json({ success: true, token, username: user.username });
    } catch (error) {
        console.error('Login error:', error);
        res.status(500).json({ error: 'Giriş sırasında bir hata oluştu' });
    }
});

app.get('/api/auth/me', authMiddleware, (req, res) => {
    res.json({ success: true, username: req.username, userId: req.userId });
});

// Get user stats (limits)
app.get('/api/user/status', authMiddleware, (req, res) => {
    const today = new Date().toISOString().split('T')[0];
    let usage = db.prepare('SELECT count FROM usage_stats WHERE user_id = ? AND date = ?').get(req.userId, today);
    const used = usage ? usage.count : 0;

    res.json({
        success: true,
        used: used,
        limit: DAILY_SLIDE_LIMIT,
        remaining: DAILY_SLIDE_LIMIT - used
    });
});

// ==================== PRESENTATION ROUTES ====================
app.post('/api/generate', authMiddleware, async (req, res) => {
    try {
        const { topic, slideCount, style, model, audience, transition } = req.body;
        if (!topic) return res.status(400).json({ error: 'Konu belirtilmedi' });

        const numSlides = parseInt(slideCount) || 8;

        // 1. Check Usage Limit
        let commitUsage;
        try {
            commitUsage = checkAndIncrementLimit(req.userId, numSlides);
        } catch (limitErr) {
            return res.status(403).json({ error: limitErr.message });
        }

        const crystalModel = MODEL_MAP[model] || 'mistral-large-2411';
        const presentationStyle = style || 'professional';

        const styleDescriptions = {
            professional: 'profesyonel ve kurumsal bir tonda',
            creative: 'yaratıcı ve ilham verici bir tonda',
            educational: 'eğitici ve öğretici bir tonda',
            minimal: 'minimal ve öz bir tonda',
            storytelling: 'hikaye anlatımı tarzında'
        };

        const audienceDesc = audience ? `Hedef kitle: ${audience}.` : '';
        const styleDesc = styleDescriptions[presentationStyle] || styleDescriptions.professional;

        const prompt = `Sen dünya çapında bir sunum tasarım uzmanısın. "${topic}" konusunda ${numSlides} slaytlık, ${styleDesc} bir sunum oluştur.
${audienceDesc}

Her slayt için şu JSON formatında çıktı ver:
{
  "title": "Sunum Başlığı",
  "slides": [
    {
      "slideNumber": 1,
      "title": "Slayt Başlığı",
      "content": ["Madde 1", "Madde 2", "Madde 3", "Madde 4"],
      "notes": "Konuşmacı notları",
      "layout": "title|content|two-column|image-text|quote|stats|closing",
      "bgColor": "#hex renk kodu slayt arka planı için"
    }
  ]
}

Kurallar:
- İlk slayt "title" layout olmalı (kapak slaytı)
- Son slayt "closing" layout olmalı (kapanış/teşekkür)
- Her slaytın content dizisinde en fazla 5 madde olsun
- İçerik Türkçe olmalı
- Layout türlerini çeşitli kullan
- İçerik bilgilendirici, profesyonel ve etkileyici olsun
- stats layout kullanıyorsan content dizisinde "değer|açıklama" formatında yaz
- quote layout kullanıyorsan content dizisinde ilk eleman alıntı, ikinci eleman alıntı sahibi olsun
- Her slayt için uygun bgColor belirle (koyu tonlar tercih et)

SADECE JSON formatında cevap ver, başka açıklama ekleme.`;

        const chatResponse = await mistral.chat.complete({
            model: crystalModel,
            messages: [{ role: 'user', content: prompt }],
            temperature: 0.7,
            maxTokens: 4000
        });

        let responseText = chatResponse.choices[0].message.content;
        responseText = responseText.replace(/```json\s*/gi, '').replace(/```\s*/gi, '').trim();
        const presentationData = JSON.parse(responseText);

        // 2. Commit Usage update
        commitUsage();

        // Save to database
        db.prepare('INSERT INTO presentations (user_id, title, data, theme) VALUES (?, ?, ?, ?)').run(
            req.userId, presentationData.title, JSON.stringify(presentationData), 'dark'
        );

        res.json({ success: true, presentation: presentationData, model: model });
    } catch (error) {
        console.error('Generation error:', error);
        res.status(500).json({ error: 'Sunum oluşturulurken bir hata oluştu', details: error.message });
    }
});

app.post('/api/enhance-slide', authMiddleware, async (req, res) => {
    try {
        const { slide, instruction, model } = req.body;
        const crystalModel = MODEL_MAP[model] || 'mistral-large-2411';

        const prompt = `Bu slaytı geliştir: ${JSON.stringify(slide)}
        
Kullanıcı talebi: "${instruction}"

Aynı JSON formatında güncellenmiş slaytı döndür:
{
  "slideNumber": ${slide.slideNumber},
  "title": "Güncel Başlık",
  "content": ["Madde 1", "Madde 2"],
  "notes": "Konuşmacı notları",
  "layout": "${slide.layout}"
}

SADECE JSON formatında cevap ver.`;

        const chatResponse = await mistral.chat.complete({
            model: crystalModel,
            messages: [{ role: 'user', content: prompt }],
            temperature: 0.7,
            maxTokens: 1000
        });

        let responseText = chatResponse.choices[0].message.content;
        responseText = responseText.replace(/```json\s*/gi, '').replace(/```\s*/gi, '').trim();
        const updatedSlide = JSON.parse(responseText);

        res.json({ success: true, slide: updatedSlide });
    } catch (error) {
        console.error('Enhance error:', error);
        res.status(500).json({ error: 'Slayt geliştirilemedi', details: error.message });
    }
});

// Get user presentations
app.get('/api/presentations', authMiddleware, (req, res) => {
    const presentations = db.prepare('SELECT id, title, theme, created_at FROM presentations WHERE user_id = ? ORDER BY created_at DESC').all(req.userId);
    res.json({ success: true, presentations });
});

app.get('/{*splat}', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
    console.log(`💎 Crystal AI sunucusu http://localhost:${PORT} adresinde çalışıyor`);
});
