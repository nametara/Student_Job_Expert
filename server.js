const express = require('express');
const axios = require('axios');
const path = require('path');
const session = require('express-session');
const multer = require('multer');
const fs = require('fs');
const sequelize = require('./database');
const User = require('./models/User');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.API_KEY;
const BASE_URL = 'https://api.openwebninja.com/jsearch';

// Ensure uploads directory exists
const uploadDir = path.join(__dirname, 'public', 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

// Configure multer for file uploads
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    const ext = path.extname(file.originalname);
    const baseName = path.basename(file.originalname, ext);
    // Sanitize filename
    const safeName = baseName.replace(/[^a-zA-Z0-9]/g, '_');
    cb(null, `${req.session.userId}-${uniqueSuffix}-${safeName}${ext}`);
  }
});

const fileFilter = (req, file, cb) => {
  const allowedTypes = /jpeg|jpg|png|gif|pdf|doc|docx/;
  const extname = allowedTypes.test(path.extname(file.originalname).toLowerCase());
  const mimetype = allowedTypes.test(file.mimetype);
  if (mimetype && extname) {
    cb(null, true);
  } else {
    cb(new Error('Only images, PDF, or Word documents are allowed'));
  }
};

const upload = multer({
  storage: storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB limit
  fileFilter: fileFilter
});

// Database sync
sequelize.sync({ alter: true })
  .then(() => console.log('✅ SQLite database connected & synced'))
  .catch(err => console.error('❌ Database error:', err));

// Session middleware
app.use(session({
  secret: process.env.SESSION_SECRET || 'dev-secret',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 1000 * 60 * 60 * 24 }
}));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public'), { index: false }));
// Serve uploaded files statically
app.use('/uploads', express.static(uploadDir));

// Authentication middleware
function isAuthenticated(req, res, next) {
  if (req.session.userId) return next();
  res.status(401).json({ error: 'Unauthorized' });
}

// ---------- Auth Routes ----------
app.post('/api/signup', async (req, res) => {
  try {
    const { email, password, fullName, phone, experienceLevel, workExperience } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'Email and password required' });
    if (password.length < 6) return res.status(400).json({ error: 'Password min 6 characters' });

    const normalizedEmail = email.toLowerCase().trim();
    const existingUser = await User.findOne({ where: { email: normalizedEmail } });
    if (existingUser) return res.status(409).json({ error: 'Email already registered' });

    const user = await User.create({
      email: normalizedEmail,
      password,
      fullName,
      phone,
      experienceLevel,
      workExperience
    });
    req.session.userId = user.id;
    res.status(201).json({ success: true, redirect: '/profile.html' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'Email and password required' });

    const user = await User.findOne({ where: { email: email.toLowerCase().trim() } });
    if (!user) return res.status(401).json({ error: 'Invalid email or password' });

    const isMatch = await user.comparePassword(password);
    if (!isMatch) return res.status(401).json({ error: 'Invalid email or password' });

    req.session.userId = user.id;
    res.json({ success: true, redirect: '/profile.html' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/logout', (req, res) => {
  req.session.destroy((err) => {
    if (err) return res.status(500).json({ error: 'Logout failed' });
    res.json({ success: true, redirect: '/login.html' });
  });
});

app.get('/api/session', (req, res) => {
  res.json({ authenticated: !!req.session.userId });
});

app.get('/api/user', isAuthenticated, async (req, res) => {
  try {
    const user = await User.findByPk(req.session.userId, {
      attributes: { exclude: ['password'] }
    });
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json(user);
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

// Combined save: update profile text + optional profile picture + optional resume
app.post('/api/user/save', isAuthenticated, upload.fields([
  { name: 'profilePic', maxCount: 1 },
  { name: 'resume', maxCount: 1 }
]), async (req, res) => {
  try {
    const { fullName, phone, experienceLevel, workExperience } = req.body;
    const user = await User.findByPk(req.session.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    // Update text fields
    await user.update({ fullName, phone, experienceLevel, workExperience });

    // Handle profile picture upload
    if (req.files['profilePic']) {
      const picFile = req.files['profilePic'][0];
      // Delete old picture if exists
      if (user.profilePicture) {
        const oldPath = path.join(uploadDir, path.basename(user.profilePicture));
        if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
      }
      const relativePath = `/uploads/${picFile.filename}`;
      await user.update({ profilePicture: relativePath });
    }

    // Handle resume upload
    if (req.files['resume']) {
      const resumeFile = req.files['resume'][0];
      if (user.resume) {
        const oldPath = path.join(uploadDir, path.basename(user.resume));
        if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
      }
      const relativePath = `/uploads/${resumeFile.filename}`;
      await user.update({ resume: relativePath });
    }

    // Return updated user data (excluding password)
    const updatedUser = await User.findByPk(req.session.userId, {
      attributes: { exclude: ['password'] }
    });
    res.json(updatedUser);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Save failed' });
  }
});

// Forgot / Reset Password
app.post('/api/forgot-password', async (req, res) => {
  try {
    const { email } = req.body;
    const user = await User.findOne({ where: { email: email.toLowerCase().trim() } });
    if (!user) return res.status(404).json({ error: 'Email not found' });
    res.json({ success: true, email: user.email });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/reset-password', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password || password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }
    const user = await User.findOne({ where: { email: email.toLowerCase().trim() } });
    if (!user) return res.status(404).json({ error: 'User not found' });
    await user.update({ password });
    res.json({ success: true, message: 'Password updated' });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------- JSearch API (Protected) ----------
app.get('/api/search', isAuthenticated, async (req, res) => {
  const { query, page = 1, num_pages = 1, country = 'us', language = 'en', date_posted = 'all' } = req.query;
  if (!query) return res.status(400).json({ error: 'Query required' });
  try {
    const response = await axios.get(`${BASE_URL}/search`, {
      headers: { 'X-API-Key': API_KEY },
      params: { query, page, num_pages, country, language, date_posted }
    });
    res.json(response.data);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'API request failed' });
  }
});

app.get('/api/job-details', isAuthenticated, async (req, res) => {
  const { job_id, country = 'us', language = 'en' } = req.query;
  if (!job_id) return res.status(400).json({ error: 'job_id required' });
  try {
    const response = await axios.get(`${BASE_URL}/job-details`, {
      headers: { 'X-API-Key': API_KEY },
      params: { job_id, country, language }
    });
    res.json(response.data);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'API request failed' });
  }
});

// ---------- HTML Routes ----------
app.get('/search.html', (req, res) => {
  if (!req.session.userId) return res.redirect('/login.html');
  res.sendFile(path.join(__dirname, 'public', 'search.html'));
});
app.get('/profile.html', (req, res) => {
  if (!req.session.userId) return res.redirect('/login.html');
  res.sendFile(path.join(__dirname, 'public', 'profile.html'));
});
app.get('/login.html', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));
app.get('/signup.html', (req, res) => res.sendFile(path.join(__dirname, 'public', 'signup.html')));
app.get('/forgotpassword.html', (req, res) => res.sendFile(path.join(__dirname, 'public', 'forgotpassword.html')));
app.get('/confirmPassword.html', (req, res) => res.sendFile(path.join(__dirname, 'public', 'confirmPassword.html')));
app.get('/', (req, res) => res.redirect('/login.html'));



// DEBUG – view all users (only in development)
app.get('/debug/users', async (req, res) => {
  const users = await require('./models/User').findAll({
    attributes: ['id', 'email', 'fullName', 'phone', 'experienceLevel']
  });
  res.json(users);
});

app.listen(PORT, () => console.log(`🚀 Server running on http://localhost:${PORT}`));