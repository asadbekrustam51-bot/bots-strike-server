'use strict';
/*
  Bots Strike server: accounts + room list over Socket.IO.

  Environment variables (set them in Render -> Environment):
    DATABASE_URL  Postgres connection string. Without it accounts are kept in a
                  local file and are LOST on every redeploy/restart.
    DEV_NICK      developer account nick (e.g. Water)
    DEV_PASS      developer account password (never put it in the code)
*/
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const DEV_NICK = (process.env.DEV_NICK || '').trim();
const DEV_PASS = process.env.DEV_PASS || '';

const E = code => Object.assign(new Error(code), { code });

// ---------- passwords and tokens ----------
const scrypt = (pw, salt) => new Promise((res, rej) =>
    crypto.scrypt(pw, salt, 64, (e, k) => (e ? rej(e) : res(k.toString('hex')))));

async function hashPw(pw) {
    const salt = crypto.randomBytes(16).toString('hex');
    return { salt, hash: await scrypt(pw, salt) };
}

async function checkPw(pw, acc) {
    const h = await scrypt(pw, acc.salt);
    return crypto.timingSafeEqual(Buffer.from(h, 'hex'), Buffer.from(acc.hash, 'hex'));
}

const sha = s => crypto.createHash('sha256').update(s).digest('hex');

// ---------- storage ----------
async function initStore() {
    if (process.env.DATABASE_URL) {
        const { Pool } = require('pg');
        const pool = new Pool({
            connectionString: process.env.DATABASE_URL,
            ssl: process.env.PGSSL === 'off' ? false : { rejectUnauthorized: false },
        });
        await pool.query(`CREATE TABLE IF NOT EXISTS accounts (
            nick TEXT PRIMARY KEY, display TEXT NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'player', kills INT NOT NULL DEFAULT 0,
            deaths INT NOT NULL DEFAULT 0, games INT NOT NULL DEFAULT 0, created BIGINT NOT NULL)`);
        await pool.query('ALTER TABLE accounts ADD COLUMN IF NOT EXISTS banned BOOLEAN NOT NULL DEFAULT FALSE');
        await pool.query(`CREATE TABLE IF NOT EXISTS sessions (
            th TEXT PRIMARY KEY, nick TEXT NOT NULL REFERENCES accounts(nick) ON DELETE CASCADE,
            created BIGINT NOT NULL)`);
        console.log('[store] Postgres: accounts are saved permanently');
        return {
            getAcc: async nick => (await pool.query('SELECT * FROM accounts WHERE nick=$1', [nick])).rows[0] || null,
            createAcc: a => pool.query(
                'INSERT INTO accounts(nick,display,salt,hash,role,created) VALUES($1,$2,$3,$4,$5,$6)',
                [a.nick, a.display, a.salt, a.hash, a.role, Date.now()]),
            setAuth: (nick, display, salt, hash, role) => pool.query(
                'UPDATE accounts SET display=$2, salt=$3, hash=$4, role=$5 WHERE nick=$1',
                [nick, display, salt, hash, role]),
            saveStats: (nick, k, d, g) => pool.query(
                'UPDATE accounts SET kills=$2, deaths=$3, games=$4 WHERE nick=$1', [nick, k, d, g]),
            addSession: (th, nick) => pool.query(
                'INSERT INTO sessions(th,nick,created) VALUES($1,$2,$3)', [th, nick, Date.now()]),
            getSession: async th => ((await pool.query('SELECT nick FROM sessions WHERE th=$1', [th])).rows[0] || {}).nick || null,
            delSession: th => pool.query('DELETE FROM sessions WHERE th=$1', [th]),
            count: async () => +(await pool.query('SELECT COUNT(*) FROM accounts')).rows[0].count,
            list: async q => (await pool.query(
                'SELECT nick,display,role,kills,deaths,games,banned,created FROM accounts WHERE position($1 in nick) > 0 ORDER BY created DESC LIMIT 50',
                [q])).rows.map(r => ({ ...r, created: +r.created })),
            setBanned: (nick, b) => pool.query('UPDATE accounts SET banned=$2 WHERE nick=$1', [nick, !!b]),
            delSessionsOf: nick => pool.query('DELETE FROM sessions WHERE nick=$1', [nick]),
        };
    }

    // Fallback: JSON file. Render's free disk is wiped on redeploy and restart.
    console.warn('[store] DATABASE_URL is not set: accounts are kept in a file and WILL BE LOST on restart');
    const file = path.join(__dirname, 'accounts.json');
    let db = { accounts: {}, sessions: {} };
    try { db = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { /* first start */ }
    let timer = null;
    const save = () => {
        clearTimeout(timer);
        timer = setTimeout(() => fs.writeFile(file, JSON.stringify(db), () => {}), 500);
    };
    return {
        getAcc: async nick => db.accounts[nick] || null,
        createAcc: async a => { db.accounts[a.nick] = { ...a, kills: 0, deaths: 0, games: 0, banned: false, created: Date.now() }; save(); },
        setAuth: async (nick, display, salt, hash, role) => {
            Object.assign(db.accounts[nick], { display, salt, hash, role }); save();
        },
        saveStats: async (nick, k, d, g) => {
            Object.assign(db.accounts[nick], { kills: k, deaths: d, games: g }); save();
        },
        addSession: async (th, nick) => { db.sessions[th] = nick; save(); },
        getSession: async th => db.sessions[th] || null,
        delSession: async th => { delete db.sessions[th]; save(); },
        count: async () => Object.keys(db.accounts).length,
        list: async q => Object.values(db.accounts).filter(a => a.nick.includes(q))
            .sort((a, b) => (b.created || 0) - (a.created || 0)).slice(0, 50)
            .map(a => ({ nick: a.nick, display: a.display, role: a.role, kills: a.kills, deaths: a.deaths, games: a.games, banned: !!a.banned, created: a.created || 0 })),
        setBanned: async (nick, b) => { db.accounts[nick].banned = !!b; save(); },
        delSessionsOf: async nick => {
            for (const th of Object.keys(db.sessions)) if (db.sessions[th] === nick) delete db.sessions[th];
            save();
        },
    };
}

// ---------- helpers ----------
const NICK_RE = /^[a-z0-9_]{3,16}$/;
const profile = (a, token) => ({
    nick: a.nick,
    name: a.display,
    role: a.role,
    pf: { kills: a.kills, deaths: a.deaths, games: a.games },
    ...(token ? { token } : {}),
});

const fails = new Map(); // ip -> { n, t }
const WINDOW = 10 * 60 * 1000;
const ipOf = s => {
    const x = s.handshake.headers['x-forwarded-for'];
    return (x ? String(x).split(',')[0].trim() : s.handshake.address) || '?';
};
const isBlocked = ip => {
    const f = fails.get(ip);
    return !!f && f.n >= 8 && Date.now() - f.t < WINDOW;
};
const addFail = ip => {
    const f = fails.get(ip);
    if (!f || Date.now() - f.t > WINDOW) fails.set(ip, { n: 1, t: Date.now() });
    else { f.n++; f.t = Date.now(); }
};

// ---------- main ----------
async function main() {
    const store = await initStore();

    // developer account from environment variables
    if (DEV_NICK && DEV_PASS) {
        const key = DEV_NICK.toLowerCase();
        if (!NICK_RE.test(key) || DEV_PASS.length < 6) {
            console.error('[dev] DEV_NICK / DEV_PASS are invalid (nick 3-16 a-z0-9_, password 6+ chars)');
        } else {
            const cur = await store.getAcc(key);
            if (!cur) {
                const { salt, hash } = await hashPw(DEV_PASS);
                await store.createAcc({ nick: key, display: DEV_NICK, salt, hash, role: 'dev' });
                console.log('[dev] developer account created:', DEV_NICK);
            } else if (cur.role !== 'dev' || cur.display !== DEV_NICK || !(await checkPw(DEV_PASS, cur))) {
                const { salt, hash } = await hashPw(DEV_PASS);
                await store.setAuth(key, DEV_NICK, salt, hash, 'dev');
                console.log('[dev] developer account updated:', DEV_NICK);
            }
        }
    } else {
        console.warn('[dev] DEV_NICK / DEV_PASS are not set: no developer account');
    }

    const gameFile = path.join(__dirname, 'index.html');
    const server = http.createServer((req, res) => {
        const url = (req.url || '/').split('?')[0];
        if (url === '/health') {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            return res.end('ok');
        }
        if ((url === '/' || url === '/index.html') && fs.existsSync(gameFile)) {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
            return fs.createReadStream(gameFile).pipe(res);
        }
        if (url === '/') {
            res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
            return res.end('Bots Strike server is running');
        }
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not found');
    });

    const io = new Server(server, { cors: { origin: '*' }, maxHttpBufferSize: 1e5 });
    const rooms = new Map(); // code -> { name, host, map, n, ts }

    const auth = async token => {
        if (typeof token !== 'string' || token.length < 20 || token.length > 200) throw E('LOGIN');
        const nick = await store.getSession(sha(token));
        if (!nick) throw E('LOGIN');
        const acc = await store.getAcc(nick);
        if (!acc) throw E('LOGIN');
        if (acc.banned) throw E('BANNED');
        return acc;
    };

    const online = new Map(); // nick -> Set(sockets)

    const newSession = async acc => {
        const token = crypto.randomBytes(32).toString('hex');
        await store.addSession(sha(token), acc.nick);
        return token;
    };

    io.on('connection', socket => {
        const bind = acc => {
            if (socket.nick && online.has(socket.nick)) online.get(socket.nick).delete(socket);
            socket.nick = acc.nick;
            if (!online.has(acc.nick)) online.set(acc.nick, new Set());
            online.get(acc.nick).add(socket);
        };
        socket.on('disconnect', () => {
            if (socket.nick && online.has(socket.nick)) online.get(socket.nick).delete(socket);
        });

        // wraps a handler: always answers through the ack callback
        const on = (ev, fn) => socket.on(ev, async (data, cb) => {
            if (typeof cb !== 'function') cb = () => {};
            try {
                cb(await fn(data && typeof data === 'object' ? data : {}));
            } catch (e) {
                if (!e.code) console.error('[error]', ev, e);
                cb({ error: e.code || 'SERVER' });
            }
        });

        on('acc:register', async d => {
            const ip = ipOf(socket);
            if (isBlocked(ip)) throw E('LOCK');
            const nick = String(d.nick || '').trim().toLowerCase();
            const pass = String(d.pass || '');
            if (!NICK_RE.test(nick)) throw E('NICK');
            if (pass.length < 6 || pass.length > 64) throw E('PASS');
            if (await store.getAcc(nick)) throw E('EXISTS');
            const { salt, hash } = await hashPw(pass);
            const acc = { nick, display: nick, salt, hash, role: 'player', kills: 0, deaths: 0, games: 0 };
            try { await store.createAcc(acc); } catch (_) { throw E('EXISTS'); }
            bind(acc);
            return profile(acc, await newSession(acc));
        });

        on('acc:login', async d => {
            const ip = ipOf(socket);
            if (isBlocked(ip)) throw E('LOCK');
            const nick = String(d.nick || '').trim().toLowerCase();
            const pass = String(d.pass || '');
            const acc = NICK_RE.test(nick) ? await store.getAcc(nick) : null;
            if (!acc || pass.length > 64 || !(await checkPw(pass, acc))) {
                addFail(ip);
                throw E('BAD');
            }
            fails.delete(ip);
            if (acc.banned) throw E('BANNED');
            bind(acc);
            return profile(acc, await newSession(acc));
        });

        on('acc:resume', async d => {
            const acc = await auth(d.token);
            bind(acc);
            return profile(acc);
        });

        on('acc:logout', async d => {
            if (typeof d.token === 'string') await store.delSession(sha(d.token));
            return { ok: true };
        });

        on('acc:save', async d => {
            const acc = await auth(d.token);
            // statistics only grow, and not by more than 500 per save
            const fix = (v, old) => {
                v = Math.floor(+v);
                if (!Number.isFinite(v) || v < old) return old;
                return Math.min(v, old + 500);
            };
            const k = fix(d.kills, acc.kills), de = fix(d.deaths, acc.deaths), g = fix(d.games, acc.games);
            await store.saveStats(acc.nick, k, de, g);
            return { ok: true };
        });

        on('room:set', async d => {
            const acc = await auth(d.token);
            const code = String(d.code || '');
            if (!/^[A-Za-z0-9_-]{1,16}$/.test(code)) throw E('ROOM');
            rooms.set(code, {
                code,
                name: String(d.name || '').slice(0, 40),
                host: acc.display,
                map: String(d.map === undefined ? '' : d.map).slice(0, 30),
                n: Math.max(1, Math.min(32, Math.floor(+d.n) || 1)),
                ts: Date.now(),
            });
            return { ok: true };
        });

        on('room:del', async d => {
            const acc = await auth(d.token);
            const r = rooms.get(String(d.code || ''));
            if (r && r.host === acc.display) rooms.delete(r.code);
            return { ok: true };
        });

        on('room:list', async () => {
            const now = Date.now();
            for (const [c, r] of rooms) if (now - r.ts > 60000) rooms.delete(c);
            return { rooms: [...rooms.values()].map(({ ts, ...r }) => r).slice(0, 50) };
        });

        on('dev:announce', async d => {
            const acc = await auth(d.token);
            if (acc.role !== 'dev') throw E('DENY');
            const text = String(d.text || '').trim().slice(0, 200);
            if (!text) throw E('EMPTY');
            io.emit('announce', text);
            return { ok: true };
        });

        on('dev:list', async d => {
            const me = await auth(d.token);
            if (me.role !== 'dev') throw E('DENY');
            const q = String(d.q || '').trim().toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 16);
            return { accounts: await store.list(q), total: await store.count() };
        });

        on('dev:ban', async d => {
            const me = await auth(d.token);
            if (me.role !== 'dev') throw E('DENY');
            const nick = String(d.nick || '').trim().toLowerCase();
            const target = NICK_RE.test(nick) ? await store.getAcc(nick) : null;
            if (!target) throw E('NOUSER');
            if (target.role === 'dev') throw E('DENY');
            const banned = !!d.banned;
            await store.setBanned(nick, banned);
            if (banned) {
                await store.delSessionsOf(nick);
                for (const s of online.get(nick) || []) s.emit('banned');
            }
            return { ok: true, nick, banned };
        });

        on('dev:stats', async d => {
            const acc = await auth(d.token);
            if (acc.role !== 'dev') throw E('DENY');
            return { accounts: await store.count(), online: io.engine.clientsCount, rooms: rooms.size };
        });
    });

    server.listen(PORT, () => console.log('Bots Strike server listening on port', PORT));
}

process.on('unhandledRejection', e => console.error('[unhandledRejection]', e));
main().catch(e => { console.error('Startup failed:', e); process.exit(1); });
