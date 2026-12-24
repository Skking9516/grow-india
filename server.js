const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');

const app = express();
app.use(express.json({ limit: '15mb' }));
app.use(cors());
app.use(express.static(path.join(__dirname, 'public')));

const MONGO_URI = process.env.MONGO_URI || 'mongodb+srv://admin:04062006@cluster0.j7cwnei.mongodb.net/?retryWrites=true&w=majority';
const ADMIN_PIN = process.env.ADMIN_PIN || '246810';
const TOKEN_SECRET = process.env.TOKEN_SECRET || crypto.randomBytes(32).toString('hex');

mongoose.connect(MONGO_URI)
  .then(() => console.log('MongoDB connected'))
  .catch(err => console.error('DB error:', err));

const AppDataSchema = new mongoose.Schema({
  key: { type: String, unique: true },
  rev: { type: Number, default: 0 },
  data: { type: Object, default: {} }
});
const AppData = mongoose.model('AppData', AppDataSchema);

let writeQueue = Promise.resolve();
function enqueueWrite(fn) {
  const next = writeQueue.then(fn, fn);
  writeQueue = next.catch(() => {});
  return next;
}

function signAdminToken() {
  const payload = Buffer.from(JSON.stringify({ role: 'admin', exp: Date.now() + 7 * 24 * 60 * 60 * 1000 })).toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyAdminToken(token) {
  if (!token || !token.includes('.')) return false;
  const [payload, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url');
  if (sig !== expected) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return data.role === 'admin' && Date.now() < data.exp;
  } catch (_) {
    return false;
  }
}

app.post('/api/admin/auth', (req, res) => {
  const { pin } = req.body || {};
  if (String(pin) !== String(ADMIN_PIN)) {
    return res.status(401).json({ success: false, error: 'Invalid PIN' });
  }
  res.json({ success: true, token: signAdminToken() });
});

app.get('/api/admin/verify', (req, res) => {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!verifyAdminToken(token)) return res.status(401).json({ valid: false });
  res.json({ valid: true });
});

app.get('/api/load', async (req, res) => {
  try {
    const doc = await AppData.findOne({ key: 'main_store' });
    if (!doc) return res.json(null);
    res.json({ ...(doc.data || {}), _rev: doc.rev || 0 });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/save', async (req, res) => {
  try {
    const result = await enqueueWrite(async () => {
      const body = req.body || {};
      const incoming = body.data && typeof body.data === 'object' ? body.data : body;
      const clientRev = Number(body._rev ?? incoming._rev ?? 0);
      const clean = { ...incoming };
      delete clean._rev;

      let doc = await AppData.findOne({ key: 'main_store' });
      if (!doc) {
        doc = await AppData.create({ key: 'main_store', rev: 1, data: clean });
        return { success: true, rev: doc.rev };
      }

      const current = doc.data || {};
      const mergedUsers = { ...(current.users || {}) };

      if (clean.users && typeof clean.users === 'object') {
        Object.keys(clean.users).forEach((phone) => {
          const nextU = clean.users[phone];
          const prevU = mergedUsers[phone];
          if (!prevU) {
            mergedUsers[phone] = nextU;
            return;
          }
          const prevBal = Number(prevU.balance || 0);
          const nextBal = Number(nextU.balance || 0);
          const prevTradesLen = Array.isArray(prevU.trades) ? prevU.trades.length : 0;
          const nextTradesLen = Array.isArray(nextU.trades) ? nextU.trades.length : 0;
          const isStale = clientRev < (doc.rev || 0);

          mergedUsers[phone] = {
            ...prevU,
            ...nextU,
            balance: isStale ? (prevTradesLen > nextTradesLen ? prevBal : Math.max(prevBal, nextBal)) : nextBal,
            lastDay: nextU.lastDay || prevU.lastDay || null,
            lastSignalDay: nextU.lastSignalDay || prevU.lastSignalDay || null
          };
        });
      }

      doc.data = {
        ...current,
        ...clean,
        users: mergedUsers,
        settings: { ...(current.settings || {}), ...(clean.settings || {}) }
      };
      doc.rev = (doc.rev || 0) + 1;
      doc.markModified('data');
      await doc.save();

      return { success: true, rev: doc.rev };
    });

    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
